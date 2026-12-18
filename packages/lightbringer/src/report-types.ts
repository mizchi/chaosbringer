import type { Page } from "playwright";
import type { OtelSpan } from "./otel";
import type { SpanNetwork, NetworkReport } from "./analyze/network";
import type { SpanRender, SpanCpu } from "./analyze/render";
import type { SpanMemory, MemoryTrend } from "./analyze/memory";
import type { Coverage } from "./analyze/coverage";
import type { SpanLayoutShift } from "./analyze/layout-shift";
import type { PaintWaitRecord } from "./paint-wait";
import type {
  VitalSample,
  SpanInteraction,
  SpanFrames,
} from "./analyze/vitals";
import type { NetworkFindings } from "./analyze/request-findings";
import type { NetworkAudit } from "./analyze/network-audit";
import type { NavigationReport } from "./analyze/navigation";
import type { HeapProfileReport } from "./analyze/heap-profile";
import type { CompositingReport } from "./analyze/compositing";

// ---------------------------------------------------------------------------
// Report types (the contract layer). The per-domain fragment types
// (SpanNetwork / SpanCpu / SpanRender / SpanMemory / ...) live in ./analyze;
// the composite report types that tie them together live here, along with the
// budget gate that reads them.
// ---------------------------------------------------------------------------

/**
 * Per-span budget. Each field is an upper bound; the median gate (and optional
 * inline assert) fails when the measured value exceeds it. scriptMs is the most
 * reliable bound (±1ms); duration/blocking are noisier — gate them on the median.
 */
export interface Budget {
  durationMs?: number;
  scriptMs?: number;
  blockingMs?: number;
  encodedKB?: number;
  requestCount?: number;
  waves?: number;
  busyMs?: number;
  layoutCount?: number;
  /** upper bound on style-recalc time (ms) — the selector-match cost of a step */
  recalcStyleMs?: number;
  /** upper bound on how many elements had style recalculated */
  recalcStyleCount?: number;
  nodes?: number;
  /** upper bound on bytes loaded from third-party origins */
  thirdPartyKB?: number;
  /** upper bound on request count to third-party origins */
  thirdPartyRequestCount?: number;
  /** paint metrics are only present with PERF_TRACE=1; the gate is a no-op otherwise */
  paintMs?: number;
  paintCount?: number;
  /** GPU task time (ms); only present with PERF_TRACE=1, gate is a no-op otherwise */
  gpuMs?: number;
  /** upper bound on JS heap in use at span end (MB) */
  jsHeapUsedMB?: number;
  /** upper bound on JS heap growth during the span (MB) — catches per-step leaks */
  jsHeapDeltaMB?: number;
  /** upper bound on net event listeners added during the span — catches listener leaks */
  listenersDelta?: number;
  /** upper bound on the worst interaction latency in the span (per-step INP, ms) */
  interactionMs?: number;
  /** upper bound on dropped frames in the span (animation jank) */
  droppedFrames?: number;
  /** upper bound on the worst frame gap in the span (ms) */
  longestFrameMs?: number;
  /** upper bound on the span's layout-shift score (sum of non-input shift values; not CLS) */
  layoutShift?: number;
}

export interface SpanReport {
  name: string;
  /** measured time from action start until settle (ms) */
  durationMs: number;
  /** true if settle hit PERF_SETTLE_TIMEOUT (durationMs is then unreliable) */
  capped: boolean;
  network: SpanNetwork;
  cpu: SpanCpu;
  render: SpanRender;
  memory: SpanMemory;
  /**
   * Documents the span navigated to: observed documents whose timeOrigin (the
   * start of their navigation) falls inside the span. Absent when 0. Unlike
   * `memory.documentsDelta`, a GC cannot hide one: under memGc the forced GC
   * at span end collects the document navigated away from before the reading,
   * so `documentsDelta` reads 0 on a navigation. Only documents the collector
   * reported count (same-document navigations create none).
   */
  navigations?: number;
  /** responsiveness of interactions in the span (per-step INP); absent if none */
  interaction?: SpanInteraction;
  /** frame cadence during the span (animation smoothness); absent if too few frames */
  frames?: SpanFrames;
  /**
   * Layout shifts inside the span: the sum of shift values not caused by recent
   * input, counts, and the top shifted elements. Present on every span when the
   * browser supports the Layout Instability API (zero-filled when nothing
   * shifted); absent otherwise. Not CLS: CLS is the page's worst session window.
   */
  layoutShift?: SpanLayoutShift;
  /** span window in trace clock (monotonic μs). Used by the drilldown script. */
  traceWindowUs: [number, number];
  /** declared budget, if any (carried into the report so the median gate can read it) */
  budget?: Budget;
}

/**
 * A User Timing (performance.measure) emitted from app code, converted to an OTel
 * span. Sits inside the operation-unit SpanReport to show which implementation
 * region spent the network / CPU.
 */
export interface AppSpanReport extends OtelSpan {
  network: SpanNetwork;
  cpu: SpanCpu;
}

/** Upper bounds on page-global web-vitals (gated on the median, like span budgets). */
export interface VitalsBudget {
  LCP?: number;
  INP?: number;
  CLS?: number;
  TTFB?: number;
  FCP?: number;
}

export interface PerfReport {
  title: string;
  url: string;
  vitals: Record<string, VitalSample>;
  /** declared web-vitals budget, if any (carried so the median gate can read it) */
  vitalsBudget?: VitalsBudget;
  spans: SpanReport[];
  /** spans derived from app-code measures (OTel shape) */
  appSpans: AppSpanReport[];
  /** scenario-wide network total */
  network: NetworkReport;
  /**
   * Why requests were slow or late, from per-request CDP detail: the LCP image
   * requested below High priority, requests queued behind HTTP/1.x's per-host
   * connection limit, and the slowest requests' Server-Timing split. Absent
   * when none applies. Report-only: no budget, median or regress.
   */
  networkFindings?: NetworkFindings;
  /**
   * How the responses were delivered, per origin, and network optimisation
   * advice (preconnect, HTTP/2, LCP priority, cache lifetime, compression,
   * redirects, server wait); the advice includes `networkFindings`' LCP and
   * queueing entries. Absent when no response was recorded. Report-only.
   */
  networkAudit?: NetworkAudit;
  /**
   * How the page's one document was navigated to and where its time before the
   * first byte went (redirects, queue, DNS, connect, TLS, server wait), and why
   * a back/forward navigation missed the bfcache. Only for a run that observed
   * one document; with more, each `documents` entry has its own. Report-only.
   */
  navigation?: NavigationReport;
  /** page CSS/DOM capacity — the "why is style recalc expensive" denominator */
  css?: CssProfile;
  /** JS/CSS coverage across the scenario (PERF_COV=1) — chunk usage / dead code */
  coverage?: Coverage;
  /** image over-fetch + uncompressed-resource analysis */
  media?: MediaReport;
  /** render-blocking resources in <head> (delay first paint / LCP) */
  renderBlocking?: RenderBlocking;
  /** WebGL renderer string; "SwiftShader" means software GL (GPU numbers are fake) */
  glRenderer?: string;
  /** uncaught page errors during measurement; non-empty means results are suspect */
  pageErrors?: string[];
  /**
   * true if the in-page collector never ran (e.g. page.setContent without a
   * goto, or a document loaded after the page's last session finished)
   */
  collectorMissing?: boolean;
  /**
   * true if performance.now was already patched by page JS (e.g. a clock-skew
   * fault) when the collector installed, so span epochs may be skewed. Install
   * collectorInitScript() at context level before the fault's init script.
   */
  clockPatched?: boolean;
  /**
   * finish() found a contentful paint (or a larger image) the browser had
   * drawn but not yet presented, and waited for it before its final drain, so
   * `vitals` carry it. Present only when something was pending; `outcome`
   * `reported` means it arrived, anything else that `stillPending` did not
   * within the bound (`timeout`: frames stopped for longer than the cap).
   */
  paintWait?: PaintWaitRecord;
  /**
   * Per-document web-vitals, in navigation order — present only when more than
   * one document was observed (the top-level `vitals` are the last one's).
   */
  documents?: DocumentReport[];
  /**
   * Which functions allocated what was still live at the end of the run (after
   * a forced GC), from V8's sampling heap profiler. Only with `heapProfile`
   * (PERF_HEAP=1, --heap). Report-only.
   */
  heapProfile?: HeapProfileReport;
  /**
   * Per-route web-vitals of the run's soft navigations (same-document route
   * changes the browser attributed to an interaction), in navigation order.
   * Absent when the browser reported none. Report-only.
   */
  softNavigations?: SoftNavigationReport[];
  /**
   * Animations that ran on the main thread instead of the compositor, and the
   * page's layer count with why its layers exist. Only with `compositing`
   * (PERF_COMPOSITING=1, --compositing). Report-only.
   */
  compositing?: CompositingReport;
  /** memory growth across repeated steps (from measureRepeat); leak signal */
  trends?: MemoryTrend[];
  tracePath?: string;
}

/** One soft navigation and its web-vitals, measured from its start. */
export interface SoftNavigationReport {
  /** the URL navigated to */
  url: string;
  /** ms from its document's timeOrigin: the interaction that started it */
  startMs: number;
  /** FCP, LCP, INP, CLS as web-vitals reports them for a soft navigation (no TTFB) */
  vitals: Record<string, VitalSample>;
}

/** One observed document (a navigation) and its final web-vitals. */
export interface DocumentReport {
  url: string;
  /** the document's performance.timeOrigin (epoch ms) */
  timeOrigin: number;
  vitals: Record<string, VitalSample>;
  /** how this document was navigated to (see PerfReport.navigation) */
  navigation?: NavigationReport;
}

/**
 * Page CSS/DOM capacity. Style recalc cost is roughly O(elements × selectors that
 * survive fast-rejection), so a big DOM crossed with a big stylesheet is the
 * structural cause of an expensive recalc. This is the denominator; PERF_CSS=1 +
 * the drilldown's selector stats are the per-selector numerator.
 */
export interface CssProfile {
  styleSheets: number;
  /** total style rules across all same-origin sheets (recurses into @media) */
  cssRules: number;
  /** total selectors (comma-split selectorText) — the match-cost multiplier */
  selectors: number;
  /** live DOM element count */
  domNodes: number;
}

/**
 * Image / media weight. Two wins that a byte count alone misses: images shipped
 * far larger than they're displayed (over-fetch — a 2000px image in a 256px box),
 * and large text resources served with little/no compression. From Resource
 * Timing (encoded/decoded sizes) + DOM intrinsic-vs-rendered dimensions.
 */
export interface MediaReport {
  imageCount: number;
  imageKB: number;
  /** images whose intrinsic pixels far exceed their rendered (CSS×DPR) pixels */
  oversized: Array<{
    url: string;
    naturalPx: string;
    renderedPx: string;
    /** intrinsic area / rendered area (≥4 means ≥2× too big per dimension) */
    overFetch: number;
    kb: number;
  }>;
  /** large compressible resources shipped ~uncompressed (decoded ≈ encoded) */
  uncompressed: Array<{ url: string; kb: number; ratio: number; type: string }>;
  /** how many images were oversized before `oversized` was capped at 10 */
  oversizedCount?: number;
  /** how many resources were uncompressed before `uncompressed` was capped at 10 */
  uncompressedCount?: number;
}

/**
 * Render-blocking resources in <head>: stylesheets (the parser waits for CSSOM
 * before first paint) and parser-blocking classic scripts (no async/defer, not a
 * module). These push out first paint / LCP. Pair with the LCP attribution
 * sub-parts (TTFB / load delay / load duration / render delay) to see whether LCP
 * is server-bound, resource-bound, or render-bound.
 */
export interface RenderBlocking {
  stylesheets: string[];
  scripts: string[];
}

/** Strategy that waits until the page has settled after an action. */
export type Settle = (page: Page) => Promise<void>;

/** A metric a per-span budget can bound: one of Budget's fields. */
export type BudgetMetric = keyof Budget;

/**
 * Map a budget field to the actual value on a span report; undefined when the
 * span did not measure it (paint / GPU without PERF_TRACE, a span with no
 * interaction or too few frames). Exported so any driver that checks spans
 * against a Budget (chaosbringer's `perfBudgets`) reads the same values, and
 * so its list of valid metric names is this object's keys, not a copy.
 */
export const BUDGET_METRIC: Readonly<Record<BudgetMetric, (s: SpanReport) => number | undefined>> = {
  durationMs: (s) => s.durationMs,
  scriptMs: (s) => s.render.scriptMs,
  blockingMs: (s) => s.cpu.blockingMs,
  encodedKB: (s) => s.network.encodedKB,
  requestCount: (s) => s.network.requestCount,
  waves: (s) => s.network.waves,
  busyMs: (s) => s.network.busyMs,
  layoutCount: (s) => s.render.layoutCount,
  recalcStyleMs: (s) => s.render.recalcStyleMs,
  recalcStyleCount: (s) => s.render.recalcStyleCount,
  nodes: (s) => s.render.nodes,
  thirdPartyKB: (s) => s.network.thirdParty?.encodedKB,
  thirdPartyRequestCount: (s) => s.network.thirdParty?.requestCount,
  paintMs: (s) => s.render.paintMs,
  paintCount: (s) => s.render.paintCount,
  gpuMs: (s) => s.render.gpuMs,
  jsHeapUsedMB: (s) => s.memory?.jsHeapUsedMB,
  jsHeapDeltaMB: (s) => s.memory?.jsHeapDeltaMB,
  listenersDelta: (s) => s.memory?.listenersDelta,
  interactionMs: (s) => s.interaction?.maxDurationMs,
  droppedFrames: (s) => s.frames?.droppedFrames,
  longestFrameMs: (s) => s.frames?.longestFrameMs,
  layoutShift: (s) => s.layoutShift?.score,
};

/** Budget violations on a single run (actual > budget). */
export function checkBudgets(report: PerfReport): string[] {
  const out: string[] = [];
  for (const s of report.spans) {
    if (!s.budget) continue;
    for (const k of Object.keys(s.budget) as (keyof Budget)[]) {
      const limit = s.budget[k];
      if (limit == null) continue;
      // An unmeasured metric cannot exceed its budget (it used to read as 0,
      // which never exceeds a non-negative limit either).
      const actual = BUDGET_METRIC[k](s);
      if (actual !== undefined && actual > limit) {
        out.push(`${s.name}.${k}=${actual} > budget ${limit}`);
      }
    }
  }
  if (report.vitalsBudget) {
    for (const k of Object.keys(report.vitalsBudget) as (keyof VitalsBudget)[]) {
      const limit = report.vitalsBudget[k];
      const actual = report.vitals[k]?.value;
      if (limit != null && actual != null && actual > limit) {
        out.push(`vitals.${k}=${actual} > budget ${limit}`);
      }
    }
  }
  return out;
}
