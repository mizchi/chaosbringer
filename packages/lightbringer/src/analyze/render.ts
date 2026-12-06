// Render / main-thread cost analysis. Turns CDP Performance.getMetrics deltas
// (style recalc / layout / script / nodes) and trace Paint/GPUTask events into a
// span's render breakdown, plus long-task/LoAF (and LoAF script attribution) into
// its CPU breakdown.
// Pure: consumes plain metric maps, trace events, and in-page timing arrays.
import type { LoafScript } from "../browser";
import { inEpochWindow, round, type EpochWindow } from "./util";

/**
 * Render breakdown of a span (DOM change -> style recalc -> layout -> paint).
 * style/layout/script come from CDP Performance.getMetrics cumulative counters.
 * paint/GPU are filled from the trace when PERF_TRACE=1 (undefined otherwise).
 */
export interface SpanRender {
  recalcStyleCount: number;
  recalcStyleMs: number;
  layoutCount: number;
  layoutMs: number;
  /** net DOM nodes added during the span (CDP Nodes delta) — the driver of huge-DOM
   * style/layout cost. Not a memory metric; a render-cost cause. */
  nodes: number;
  /** JS execution time in the span (ms, CDP metric; distinct from cpu.blockingMs) */
  scriptMs: number;
  paintCount?: number;
  paintMs?: number;
  gpuMs?: number;
}

/** One script source of a span's long animation frames (LoAF script attribution). */
export interface LoafScriptReport {
  /** PerformanceScriptTiming.sourceURL ("" when the browser gave none) */
  source: string;
  /** sourceFunctionName ("" for a top-level script) */
  function: string;
  /** invoker of the group's longest script, e.g. "DIV#root.onclick" or a script URL */
  invoker: string;
  /** "event-listener" | "user-callback" | "classic-script" | "module-script" | "resolve-promise" | "reject-promise" */
  invokerType: string;
  /** summed script duration (ms) */
  durationMs: number;
  /** summed forced style + layout inside the kept scripts of this group (ms) */
  forcedLayoutMs: number;
  /** kept script records in the group (at most 5 per frame) */
  count: number;
}

/** CPU breakdown of a span (CPU bottleneck analysis). */
export interface SpanCpu {
  longTaskCount: number;
  /** total long task time (ms), approx. main-thread blocking */
  blockingMs: number;
  maxLongTaskMs: number;
  loafCount: number;
  /** blockingDuration of the heaviest LoAF (ms) */
  maxLoafBlockingMs: number;
  /**
   * Forced style + layout (ms) over all the scripts of the span's LoAFs (the
   * per-frame totals). Present, with loafScripts, only when an in-span LoAF
   * reported scripts; can be 0.
   */
  forcedLayoutMs?: number;
  /** top 5 script sources of the span's LoAFs, longest first (see LoafScriptReport) */
  loafScripts?: LoafScriptReport[];
}

export interface TraceEvent {
  name?: string;
  ph?: string;
  ts?: number;
  dur?: number;
}

/** CDP Performance.getMetrics cumulative counter delta -> render cost */
export function diffMetrics(
  before: Record<string, number>,
  after: Record<string, number>,
): SpanRender {
  const d = (k: string) => (after[k] ?? 0) - (before[k] ?? 0);
  // A count or a time only grows, unless the counter started over: Chromium
  // 153 resets them when a navigation swaps in a new document, so a span that
  // navigated read a negative delta (render.scriptMs -0.7). What the new
  // document counted since is then the honest, lower-bound answer.
  const grown = (k: string) => {
    const a = after[k] ?? 0;
    const b = before[k] ?? 0;
    return a >= b ? a - b : a;
  };
  return {
    recalcStyleCount: grown("RecalcStyleCount"),
    recalcStyleMs: round(grown("RecalcStyleDuration") * 1000),
    layoutCount: grown("LayoutCount"),
    layoutMs: round(grown("LayoutDuration") * 1000),
    // Nodes go down when the page removes some: a real negative.
    nodes: d("Nodes"),
    scriptMs: round(grown("ScriptDuration") * 1000),
  };
}

/**
 * Aggregate Paint count/time and GPU task time within a span window (monotonic μs).
 * The span window comes from getMetrics Timestamp, the same clock as trace ts, so
 * no conversion is needed.
 */
export function buildTraceRender(
  events: TraceEvent[],
  startUs: number,
  endUs: number,
): Pick<SpanRender, "paintCount" | "paintMs" | "gpuMs"> {
  let paintCount = 0;
  let paintMs = 0;
  let gpuMs = 0;
  for (const e of events) {
    if (e.ph !== "X" || e.ts == null || e.dur == null) continue;
    if (e.ts < startUs || e.ts > endUs) continue;
    if (e.name === "Paint") {
      paintCount += 1;
      paintMs += e.dur / 1000;
    } else if (e.name === "GPUTask") {
      gpuMs += e.dur / 1000;
    }
  }
  return { paintCount, paintMs: round(paintMs), gpuMs: round(gpuMs) };
}

const LOAF_SCRIPTS_PER_SPAN = 5;

export function buildSpanCpu(
  span: EpochWindow,
  longTasks: Array<{ epochStart: number; duration: number }>,
  loaf: Array<{
    epochStart: number;
    duration: number;
    blocking: number;
    scripts?: LoafScript[];
    forcedLayout?: number;
  }>,
): SpanCpu {
  const inWindow = (epochStart: number) => inEpochWindow(epochStart, span);
  const lt = longTasks.filter((t) => inWindow(t.epochStart));
  const lf = loaf.filter((l) => inWindow(l.epochStart));
  const cpu: SpanCpu = {
    longTaskCount: lt.length,
    blockingMs: round(lt.reduce((a, t) => a + t.duration, 0)),
    maxLongTaskMs: round(lt.reduce((a, t) => Math.max(a, t.duration), 0)),
    loafCount: lf.length,
    maxLoafBlockingMs: round(lf.reduce((a, l) => Math.max(a, l.blocking), 0)),
  };
  const withScripts = lf.filter((l) => l.scripts && l.scripts.length > 0);
  if (withScripts.length === 0) return cpu;
  // Per-frame total covers every script of the frame; older payloads only have the kept ones.
  const forced = withScripts.reduce(
    (a, l) =>
      a + (l.forcedLayout ?? l.scripts!.reduce((b, s) => b + s.forcedStyleAndLayoutDuration, 0)),
    0,
  );
  return {
    ...cpu,
    forcedLayoutMs: round(forced),
    loafScripts: groupLoafScripts(withScripts.flatMap((l) => l.scripts!)),
  };
}

function groupLoafScripts(scripts: LoafScript[]): LoafScriptReport[] {
  const groups = new Map<string, LoafScriptReport & { longest: number }>();
  for (const s of scripts) {
    const key = JSON.stringify([s.sourceURL, s.sourceFunctionName]);
    const g = groups.get(key);
    if (!g) {
      groups.set(key, {
        source: s.sourceURL,
        function: s.sourceFunctionName,
        invoker: s.invoker,
        invokerType: s.invokerType,
        durationMs: s.duration,
        forcedLayoutMs: s.forcedStyleAndLayoutDuration,
        count: 1,
        longest: s.duration,
      });
      continue;
    }
    g.durationMs += s.duration;
    g.forcedLayoutMs += s.forcedStyleAndLayoutDuration;
    g.count += 1;
    if (s.duration > g.longest) {
      g.longest = s.duration;
      g.invoker = s.invoker;
      g.invokerType = s.invokerType;
    }
  }
  return [...groups.values()]
    .sort(
      (a, b) =>
        b.durationMs - a.durationMs ||
        a.source.localeCompare(b.source) ||
        a.function.localeCompare(b.function),
    )
    .slice(0, LOAF_SCRIPTS_PER_SPAN)
    .map((g) => ({
      source: g.source,
      function: g.function,
      invoker: g.invoker,
      invokerType: g.invokerType,
      durationMs: round(g.durationMs),
      forcedLayoutMs: round(g.forcedLayoutMs),
      count: g.count,
    }));
}
