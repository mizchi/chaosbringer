import { toOtelSpans } from "./otel";
import { kb, round, type EpochWindow } from "./analyze/util";
import {
  domainOfUrl,
  shortenUrl,
  buildGlobalNetwork,
  buildSpanNetwork,
  type NetReq,
} from "./analyze/network";
import { priorityRank } from "./analyze/request-detail";
import {
  buildTraceRender,
  buildSpanCpu,
  type TraceEvent,
} from "./analyze/render";
import { buildSpanLayoutShift } from "./analyze/layout-shift";
import { buildNetworkFindings } from "./analyze/request-findings";
import { auditNetwork } from "./analyze/network-audit";
import { buildNavigations, type NavigationReport } from "./analyze/navigation";
import { buildTrends } from "./analyze/memory";
import type { CoverageReport } from "./analyze/coverage";
import {
  pickAttribution,
  buildSpanInteraction,
  buildSpanFrames,
  type VitalSample,
} from "./analyze/vitals";
import { palette } from "./color";
import type { BrowserMetric, PerfWindow } from "./browser";
import { accumulateSnapshot, type AccumulatedEntries } from "./accumulator";
import type { RawSpan } from "./controller";
import {
  checkBudgets,
  type PerfReport,
  type SpanReport,
  type AppSpanReport,
} from "./report-types";

// ---------------------------------------------------------------------------
// Report assembly. Pulls the per-domain breakdowns from ./analyze and composes
// them into the SpanReport / PerfReport contract.
// ---------------------------------------------------------------------------

/** Convert a document's raw web-vitals into report samples. */
function toVitalSamples(
  raw: Record<string, BrowserMetric>,
): Record<string, VitalSample> {
  const vitals: Record<string, VitalSample> = {};
  for (const [name, m] of Object.entries(raw)) {
    vitals[name] = {
      value: round(m.value),
      rating: m.rating,
      attribution: pickAttribution(name, m.attribution),
    };
  }
  return vitals;
}

/**
 * One recorded span's report, from the entries and requests gathered so far.
 * `buildReport` maps every span through this; `PerfSession.peekSpan` calls it
 * on its own, mid-scenario, for a caller that wants the span it just closed
 * without finishing the session. `firstPartyDomain` is the page's registrable
 * domain ("" when it has no host: everything counts as first-party).
 */
export function buildSpanReport(
  s: RawSpan,
  entries: AccumulatedEntries,
  reqs: NetReq[],
  firstPartyDomain: string,
  renderEvents?: TraceEvent[],
  /** every recorded span's start (epoch ms): a poll repeats within a step, see `buildSpanNetwork` */
  stepStarts: readonly number[] = [s.startEpochMs],
): SpanReport {
  const render = renderEvents
    ? {
        ...s.render,
        ...buildTraceRender(renderEvents, s.traceStartUs, s.traceEndUs),
      }
    : s.render;
  // A navigation's timeOrigin is on the same epoch clock as the span bounds
  // (both come from the page's `timeOrigin + performance.now()`).
  const navigations = entries.documents.filter(
    (d) => d.timeOrigin >= s.startEpochMs && d.timeOrigin <= s.endEpochMs,
  ).length;
  return {
    name: s.name,
    durationMs: round(s.endEpochMs - s.startEpochMs),
    capped: s.capped,
    network: buildSpanNetwork(s, reqs, firstPartyDomain, entries.documents.map((d) => d.timeOrigin), stepStarts),
    cpu: buildSpanCpu(s, entries.longTasks, entries.loaf),
    render,
    memory: s.memory,
    ...(navigations > 0 ? { navigations } : {}),
    interaction: buildSpanInteraction(s, entries.events, entries.loaf),
    frames: buildSpanFrames(s, entries.frames),
    ...(entries.layoutShiftSupported
      ? { layoutShift: buildSpanLayoutShift(s, entries.layoutShifts ?? []) }
      : {}),
    traceWindowUs: [s.traceStartUs, s.traceEndUs],
    budget: s.budget,
  };
}

/** The registrable domain `buildReport` / `peekSpan` treat as first-party for `url`. */
export function firstPartyDomainOf(url: string): string {
  return domainOfUrl(url) ?? "";
}

/**
 * Assemble the report from the node-side accumulated entries (every drained
 * document, already in epoch ms). `vitals` is the latest document's; when more
 * than one document was observed, `documents` lists each one's vitals.
 */
export function buildReport(
  title: string,
  url: string,
  entries: AccumulatedEntries,
  spans: RawSpan[],
  reqs: NetReq[],
  /** pre-filtered Paint / GPUTask events (not the full trace) for per-span paint/GPU */
  renderEvents?: TraceEvent[],
): PerfReport;
/** @deprecated single-document form: a `window.__perf` snapshot + its timeOrigin. */
export function buildReport(
  title: string,
  url: string,
  raw: NonNullable<PerfWindow["__perf"]>,
  timeOrigin: number,
  spans: RawSpan[],
  reqs: NetReq[],
  renderEvents?: TraceEvent[],
): PerfReport;
export function buildReport(
  title: string,
  url: string,
  source: AccumulatedEntries | NonNullable<PerfWindow["__perf"]>,
  ...rest: unknown[]
): PerfReport {
  let entries: AccumulatedEntries;
  let spans: RawSpan[];
  let reqs: NetReq[];
  let renderEvents: TraceEvent[] | undefined;
  if (typeof rest[0] === "number") {
    entries = accumulateSnapshot(
      source as NonNullable<PerfWindow["__perf"]>,
      rest[0],
      url,
    );
    [, spans, reqs, renderEvents] = rest as [number, RawSpan[], NetReq[], TraceEvent[]?];
  } else {
    entries = source as AccumulatedEntries;
    [spans, reqs, renderEvents] = rest as [RawSpan[], NetReq[], TraceEvent[]?];
  }

  // The page's own registrable domain anchors first- vs third-party.
  const firstPartyDomain = firstPartyDomainOf(url);

  const docs = entries.documents;
  const last = docs[docs.length - 1];
  const vitals = toVitalSamples(last?.vitals ?? {});
  const lcpUrl = vitals.LCP?.attribution.url;
  const networkFindings = buildNetworkFindings(reqs, typeof lcpUrl === "string" ? lcpUrl : undefined, last?.timeOrigin, spans);
  const networkAudit = auditNetwork(reqs, networkFindings);
  const navigations = buildNavigations(docs, reqs);

  const { longTasks, loaf } = entries;
  const documentStarts = entries.documents.map((d) => d.timeOrigin);
  const stepStarts = spans.map((s) => s.startEpochMs);

  const spanReports: SpanReport[] = spans.map((s) =>
    buildSpanReport(s, entries, reqs, firstPartyDomain, renderEvents, stepStarts),
  );

  // app measures -> OTel spans -> network/CPU correlation. Measures were shifted
  // to epoch ms at drain time (each with its own document's timeOrigin), so the
  // conversion's timeOrigin is 0.
  const appSpans: AppSpanReport[] = toOtelSpans(entries.measures, 0).map(
    (s) => {
      const win: EpochWindow = {
        startEpochMs: s.startUnixMs,
        endEpochMs: s.endUnixMs,
      };
      return {
        ...s,
        network: buildSpanNetwork(win, reqs, firstPartyDomain, documentStarts, stepStarts),
        cpu: buildSpanCpu(win, longTasks, loaf),
      };
    },
  );

  const trends = buildTrends(spanReports);
  const softNavigations = docs.flatMap((d) =>
    (d.softNavigations ?? []).map((s) => ({ url: s.url, startMs: round(s.startTime), vitals: toVitalSamples(s.vitals) })),
  );

  return {
    title,
    url,
    vitals,
    spans: spanReports,
    appSpans,
    network: buildGlobalNetwork(reqs, firstPartyDomain),
    ...(networkFindings ? { networkFindings } : {}),
    ...(networkAudit.origins.length > 0 || networkAudit.advice.length > 0 ? { networkAudit } : {}),
    ...(docs.length === 1 && navigations[0] ? { navigation: navigations[0] } : {}),
    ...(trends.length ? { trends } : {}),
    ...(softNavigations.length ? { softNavigations } : {}),
    ...(docs.length > 1
      ? {
          documents: docs.map((d, i) => ({
            url: d.url,
            timeOrigin: d.timeOrigin,
            vitals: toVitalSamples(d.vitals),
            ...(navigations[i] ? { navigation: navigations[i] } : {}),
          })),
        }
      : {}),
  };
}

/** The summary's `nav` line (and a `bfcache` line on a miss) for one navigation. */
function navigationLines(n: NavigationReport, url?: string): string[] {
  const p = palette;
  const phases: Array<[string, number | undefined]> = [
    ["queue", n.queueMs], ["dns", n.dnsMs], ["connect", n.connectMs], ["tls", n.tlsMs], ["server", n.waitMs],
  ];
  const parts = [
    ...(n.redirectCount !== undefined ? [`redirect ${n.redirectCount} (${n.redirectMs ?? 0}ms)`] : []),
    ...phases.filter(([, v]) => v !== undefined).map(([k, v]) => `${k} ${v}`),
  ];
  const tail = parts.length && phases.some(([, v]) => v !== undefined) ? "ms" : "";
  const body = n.activationStart !== undefined ? `prerendered, activated at ${n.activationStart}ms` : parts.join(" / ") + tail;
  const out = [`    ${p.dim("nav   ")} ${[n.type, body, url && p.dim(url)].filter(Boolean).join("  ")}`];
  if (n.bfcache === "disabled") out.push(p.dim("    bfcache disabled (launched with --disable-back-forward-cache)"));
  else if (n.bfcache) out.push(`    ${p.dim("bfcache")} ${p.yellow(`not restored: ${n.bfcache.map((b) => b.reason).join(", ")}`)}`);
  return out;
}

export function logSummary(report: PerfReport, memGc: boolean = false): void {
  const p = palette;
  const lines: string[] = [];

  // The colour scheme encodes importance, not just decoration:
  //   red    = a problem you should act on (budget broken, leak, invalid run)
  //   yellow = notable / worth a look (slow step, jank, over-fetch, capped)
  //   green  = good (a passing web-vital rating)
  //   dim    = routine / zero-cost — present for completeness, not attention
  // Metric labels are dimmed so the values stand out. When stdout isn't a TTY
  // every helper is the identity function, so piped/CI output stays plain.

  /** A metric line: dimmed label, then body. The whole line dims when quiet. */
  const metric = (key: string, body: string, quiet = false): string =>
    quiet
      ? p.dim(`      ${key.padEnd(6)} ${body}`)
      : `      ${p.dim(key.padEnd(6))} ${body}`;
  const sign = (n: number) => (n >= 0 ? `+${n}` : `${n}`);

  // ── page header ──────────────────────────────────────────────────────────
  lines.push(`\n${p.bold(p.cyan(`[perf] ${report.title}`))}`);
  const v = report.vitals;
  const rated = (s?: VitalSample) => {
    if (!s) return p.dim("n/a");
    const c = s.rating === "good" ? p.green : s.rating === "poor" ? p.red : p.yellow;
    return `${s.value} (${c(s.rating)})`;
  };
  lines.push(
    `  ${p.dim("vitals")} LCP=${rated(v.LCP)}  INP=${rated(v.INP)}  CLS=${rated(v.CLS)}  TTFB=${rated(v.TTFB)}`,
  );
  if (report.documents && report.documents.length > 1) {
    lines.push(
      p.dim(`    ${report.documents.length} documents observed; vitals above are the last (${shortenUrl(report.url)})`),
    );
  }
  if (report.navigation) lines.push(...navigationLines(report.navigation));
  for (const d of report.documents ?? []) {
    if (d.navigation) lines.push(...navigationLines(d.navigation, shortenUrl(d.url)));
  }
  // finish() waited for a paint the browser drew but had not presented, and
  // frames stopped for longer than the wait: the vitals above miss it.
  const pw = report.paintWait;
  if (pw?.outcome === "timeout" && pw.stillPending && pw.stillPending.length > 0) {
    const within = `within ${Math.round(pw.waitedMs)} ms (frames stopped)`;
    const still = pw.stillPending;
    if (still.includes("fcp") || still.includes("fcp-vital"))
      lines.push(`  ${p.dim("vitals")} ${p.yellow(`FCP not presented ${within}`)}`);
    if (still.includes("lcp-image"))
      lines.push(
        `  ${p.dim("vitals")} ${p.yellow(
          `LCP may be under-read: ${pw.lcpImage ? shortenUrl(pw.lcpImage.url) : "a larger image"} loaded but was not presented ${within}`,
        )}`,
      );
  }
  // LCP sub-parts (where the LCP time goes) + render-blocking resources behind it.
  const lcpAttr = v.LCP?.attribution as
    | {
        timeToFirstByte?: number;
        resourceLoadDelay?: number;
        resourceLoadDuration?: number;
        elementRenderDelay?: number;
        element?: string;
        target?: string;
      }
    | undefined;
  if (lcpAttr && (lcpAttr.timeToFirstByte != null || lcpAttr.elementRenderDelay != null)) {
    const r = (n?: number) => round(n ?? 0);
    const lcpTarget = lcpAttr.target ?? lcpAttr.element;
    lines.push(
      p.dim(
        `    lcp ttfb=${r(lcpAttr.timeToFirstByte)} / load-delay=${r(lcpAttr.resourceLoadDelay)}` +
          ` / load=${r(lcpAttr.resourceLoadDuration)} / render-delay=${r(lcpAttr.elementRenderDelay)}ms`,
      ) + (lcpTarget ? `  ${p.dim(`<${String(lcpTarget).slice(0, 40)}>`)}` : ""),
    );
  }
  if (report.renderBlocking) {
    const rb = report.renderBlocking;
    const n = rb.stylesheets.length + rb.scripts.length;
    const head = `render-blocking: ${rb.stylesheets.length} css, ${rb.scripts.length} js`;
    lines.push(
      `    ${n > 0 ? p.yellow(head) : p.dim(head)}` +
        (n > 0
          ? p.dim(`  [${[...rb.stylesheets, ...rb.scripts].slice(0, 3).map(shortenUrl).join(", ")}]`)
          : ""),
    );
  }

  // ── per step ───────────────────────────────────────────────────────────────
  for (const s of report.spans) {
    // A blank line + a ▸ header makes each step its own visual block.
    lines.push("");
    lines.push(
      `  ${p.bold(`▸ ${s.name}`)}  ${p.bold(`${s.durationMs}ms`)}` +
        (s.capped ? `  ${p.yellow("(capped — hit settle timeout)")}` : ""),
    );

    // network — dimmed when the step touched the network not at all.
    const netQuiet = s.network.requestCount === 0 && s.network.busyMs === 0;
    // when the network is busy for ~the whole span, busyMs reflects the wait
    // window (continuous loading: ads, polling), not a discrete load cost.
    const saturated = s.durationMs > 50 && s.network.busyMs / s.durationMs > 0.9;
    lines.push(
      metric(
        "net",
        `busy=${s.network.busyMs}ms  ${s.network.requestCount}reqs  ${s.network.waves}waves  ${s.network.encodedKB}KB` +
          (saturated ? p.yellow("  (net-saturated: busyMs ≈ window)") : ""),
        netQuiet,
      ),
    );
    const tp = s.network.thirdParty;
    if (tp.requestCount > 0) {
      const top = tp.byDomain.slice(0, 3).map((d) => `${d.domain} ${d.encodedKB}KB`).join(", ");
      lines.push(metric("3p", `${tp.requestCount}reqs  ${tp.encodedKB}KB  busy=${tp.busyMs}ms  [${top}]`));
    }
    // When the waterfall is deep (or request-heavy), name the code that issued the
    // requests — the network-side "who's responsible" the way the drilldown does CPU.
    if (s.network.byInitiator.length > 0 && (s.network.waves >= 2 || s.network.requestCount >= 5)) {
      const top = s.network.byInitiator.slice(0, 3).map((it) => `${it.frame} (${it.requestCount})`).join("  ");
      lines.push(`      ${p.dim("↳ from")} ${p.cyan(top)}`);
    }
    // The chain the step's requests waited through, only when something
    // would shorten it: the path alone repeats what `waves` says.
    const wf = s.network.waterfall;
    if (wf && wf.advice.length > 0) {
      lines.push(`      ${p.dim("↳ chain")}  depth=${wf.depth}  critical=${wf.criticalMs}ms`);
      for (const n of wf.path) {
        const end = round(n.startOffsetMs + n.durationMs);
        const site = n.site ? `  ${p.dim(n.site)}` : "";
        lines.push(`          ${(n.edge ?? "-").padEnd(7)} ${shortenUrl(n.url)}  ${n.startOffsetMs}→${n.unfinished ? "?" : end}ms${site}`);
      }
      for (const a of wf.advice) {
        const site = a.site ? `  ${p.cyan(a.site)}` : "";
        lines.push(`        ${p.yellow("⇢")} ${a.kind}  −${a.estimatedMs}ms (est.)  ${a.urls.length} reqs${site}`);
      }
    }

    // cpu — dimmed when the main thread was never blocked.
    const cpuQuiet =
      s.cpu.blockingMs === 0 && s.cpu.longTaskCount === 0 && s.cpu.loafCount === 0;
    const blk = s.cpu.blockingMs > 50 ? p.yellow(`block=${s.cpu.blockingMs}ms`) : `block=${s.cpu.blockingMs}ms`;
    const mt = s.cpu.maxLongTaskMs > 50 ? p.yellow(`maxTask=${s.cpu.maxLongTaskMs}ms`) : `maxTask=${s.cpu.maxLongTaskMs}ms`;
    lines.push(
      metric(
        "cpu",
        `${blk}  longtasks=${s.cpu.longTaskCount}  ${mt}  loaf=${s.cpu.loafCount}/${s.cpu.maxLoafBlockingMs}ms`,
        cpuQuiet,
      ),
    );

    // Which scripts made the span's long animation frames long (LoAF script
    // attribution) — the CPU-side "who's responsible", like ↳ from for network.
    const ls = s.cpu.loafScripts;
    if (ls && ls.length > 0) {
      const top = ls
        .slice(0, 3)
        .map((l) => {
          const where = (l.source ? shortenUrl(l.source) : "(no url)") + (l.function ? `:${l.function}` : "");
          const layout = l.forcedLayoutMs > 0 ? ` (layout ${l.forcedLayoutMs}ms)` : "";
          return `${l.invokerType} ${where} ${l.durationMs}ms${layout}`;
        })
        .join("  ");
      const forced = s.cpu.forcedLayoutMs ? `  ${p.dim(`forced=${s.cpu.forcedLayoutMs}ms`)}` : "";
      lines.push(`      ${p.dim("↳ loaf")} ${p.cyan(top)}${forced}`);
    }

    if (s.interaction) {
      const it = s.interaction;
      // per-step INP: <100 good, 100-200 needs work, >200 poor (CWV thresholds).
      const c = it.maxDurationMs > 200 ? p.red : it.maxDurationMs > 100 ? p.yellow : p.green;
      lines.push(
        metric(
          "inp",
          `${it.type}=${c(`${it.maxDurationMs}ms`)}  ${p.dim(`(input ${it.inputDelayMs} / proc ${it.processingMs} / present ${it.presentationMs})`)}` +
            (it.count > 1 ? p.dim(`  ${it.count} interactions`) : ""),
        ),
      );
      // What made it slow (LoAF join): the longest in-window script, then the split.
      const culprit = it.scripts?.[0];
      if (culprit) {
        let where = "(outside its frame's 5 longest scripts)";
        if (culprit.source !== undefined) {
          where = culprit.source ? shortenUrl(culprit.source) : "(no url)";
          if (culprit.function) where += `:${culprit.function}`;
        }
        const extra = [
          culprit.forcedLayoutMs > 0 ? `layout ${culprit.forcedLayoutMs}ms` : "",
          culprit.pauseMs > 0 ? `pause ${culprit.pauseMs}ms` : "",
        ].filter(Boolean).join(", ");
        lines.push(
          `      ${p.dim("↳ culprit")} ${p.cyan(`${culprit.invokerType || "script"} ${where} ${culprit.intersectingMs}ms in ${culprit.subpart}`)}` +
            (extra ? p.dim(` (${extra})`) : ""),
        );
      }
      if (it.breakdown) {
        const b = it.breakdown;
        lines.push(
          `      ${p.dim("↳ split  ")} ${p.dim(`script ${b.scriptMs} / layout ${b.styleAndLayoutMs} / paint ${b.paintMs} / other ${b.unattributedMs}ms`)}`,
        );
      }
    }
    // only surface frames when there's actually a hitch (static spans sit at ~60fps)
    if (s.frames && (s.frames.droppedFrames > 0 || s.frames.longestFrameMs > 33)) {
      const f = s.frames;
      lines.push(
        metric(
          "frames",
          `${f.fps}fps  ${p.yellow(`${f.droppedFrames} dropped`)}  longest=${p.yellow(`${f.longestFrameMs}ms`)}`,
        ),
      );
    }

    // only when the step actually moved the layout; thresholds are CLS's
    // (0.1 / 0.25), applied to the step's sum.
    if (s.layoutShift && s.layoutShift.count > 0) {
      const ls = s.layoutShift;
      const c = ls.score > 0.25 ? p.red : ls.score > 0.1 ? p.yellow : p.green;
      const top = ls.sources.slice(0, 3).map((src) => src.selector ?? "(removed)").join(", ");
      lines.push(
        metric(
          "cls",
          `score=${c(String(ls.score))}  ${ls.count} shift${ls.count === 1 ? "" : "s"}  max=${ls.maxValue}` +
            (top ? p.dim(`  [${top}]`) : "") +
            (ls.inputExcludedCount > 0 ? p.dim(`  (${ls.inputExcludedCount} after input)`) : ""),
        ),
      );
    }

    const r = s.render;
    const renderQuiet = r.recalcStyleCount === 0 && r.layoutCount === 0 && r.scriptMs === 0;
    const paint =
      r.paintCount !== undefined ? `  paint=${r.paintCount}/${r.paintMs}ms  gpu=${r.gpuMs}ms` : "";
    lines.push(
      metric(
        "render",
        `style=${r.recalcStyleCount}/${r.recalcStyleMs}ms  layout=${r.layoutCount}/${r.layoutMs}ms` +
          `  nodes=${r.nodes}  script=${r.scriptMs}ms${paint}`,
        renderQuiet,
      ),
    );

    const m = s.memory;
    // A single span's delta is too noisy to call a leak (every initial load grows
    // heap + listeners from zero). Leak verdicts come from the cross-step trend
    // (measureRepeat → report.trends); here we just show the numbers.
    lines.push(
      metric(
        "mem",
        `heap=${m.jsHeapUsedMB}MB (${sign(m.jsHeapDeltaMB)}MB)  arraybufs=${m.arrayBuffers}` +
          `  listeners=${m.jsEventListeners} (${sign(m.listenersDelta)})  docs=${sign(m.documentsDelta)}  domNodes=${m.domNodes}` +
          (memGc ? "" : p.dim("  (pre-GC; set PERF_MEM=1 for retained-only deltas)")),
      ),
    );
  }

  if (report.appSpans.length > 0) {
    const depthOf = (s: AppSpanReport): number => {
      if (!s.parentSpanId) return 0;
      const parent = report.appSpans.find((sp) => sp.spanId === s.parentSpanId);
      return parent ? depthOf(parent) + 1 : 0;
    };
    lines.push("");
    lines.push(`  ${p.bold("app spans")} ${p.dim("(performance.measure)")}`);
    for (const s of report.appSpans) {
      const indent = "    " + "  ".repeat(depthOf(s));
      lines.push(
        `${indent}${s.name} ${round(s.durationMs)}ms` +
          p.dim(`  net=${s.network.busyMs}ms/${s.network.encodedKB}KB  cpu=${s.cpu.blockingMs}ms`),
      );
    }
  }

  // ── summary / findings ───────────────────────────────────────────────────
  if (report.softNavigations && report.softNavigations.length > 0) {
    lines.push("");
    lines.push(`  ${p.bold("soft navigations")} ${p.dim("(per route, from the interaction that started each)")}`);
    for (const s of report.softNavigations) {
      const v = s.vitals;
      lines.push(
        `    ${shortenUrl(s.url)}  ${p.dim(`at ${s.startMs}ms`)}  FCP=${rated(v.FCP)}  LCP=${rated(v.LCP)}  INP=${rated(v.INP)}  CLS=${rated(v.CLS)}`,
      );
    }
  }
  if (report.compositing) {
    const c = report.compositing;
    lines.push("");
    lines.push(`  ${p.bold("compositing")}`);
    for (const a of c.nonCompositedAnimations ?? []) {
      const props = a.unsupportedProperties.length ? `: ${a.unsupportedProperties.join(", ")}` : "";
      lines.push(`    ${p.yellow(`non-composited animation ${a.name} on ${a.node}${props}`)} ${p.dim(`(${a.reasons.join(", ")})`)}`);
    }
    if (c.nonCompositedCount)
      lines.push(p.dim(`    (+${c.nonCompositedCount - (c.nonCompositedAnimations?.length ?? 0)} more non-composited animations)`));
    if (c.layers) {
      const why = c.layers.reasons.slice(0, 5).map((r) => `${r.reason} ${r.count}`).join(", ");
      lines.push(`    layers ${c.layers.count}${why ? `: ${why}` : ""}`);
    }
  }
  if (report.trends && report.trends.length > 0) {
    lines.push("");
    lines.push(`  ${p.bold("memory trends")} ${p.dim("(across repeated steps)")}`);
    for (const t of report.trends) {
      const unit = t.metric === "jsHeapUsedMB" ? "MB" : "";
      const series = t.values.join("→");
      const body =
        `${t.name} x${t.count}  ${t.metric} ${series}${unit}` +
        `  ${t.growth >= 0 ? "+" : ""}${t.growth}${unit} (${t.perStep >= 0 ? "+" : ""}${t.perStep}/step)`;
      // buildTrends currently yields leak trends only, but logSummary is public
      // and a hand-built report may carry non-leak (monotonic / flat) trends.
      lines.push(
        t.leak
          ? `    ${p.red(`${body}  ⚠ likely leak`)}`
          : t.monotonic
            ? `    ${body}${p.yellow("  (monotonic)")}`
            : p.dim(`    ${body}`),
      );
    }
    if (!memGc) {
      lines.push(
        p.dim("    (deltas include uncollected garbage; PERF_MEM=1 for a retained-only trend)"),
      );
    }
  }
  if (report.heapProfile) {
    const h = report.heapProfile;
    lines.push("");
    lines.push(`  ${p.bold("live heap at end")} ${p.dim(`(sampled every ${h.samplingIntervalBytes / 1024}KB, after GC)`)} ${h.totalKB}KB`);
    for (const t of h.top.slice(0, 5)) {
      const where = t.url ? `${shortenUrl(t.url)}:${t.line}:${t.column}` : "";
      lines.push(`    ${t.selfKB}KB  ${t.function}  ${p.dim(where)}`.trimEnd());
    }
  }
  if (report.css) {
    const c = report.css;
    // elements × selectors is the recalc-cost ceiling; flag when it's large
    const heavy = c.domNodes * c.selectors > 5_000_000;
    const body = `css   ${c.styleSheets} sheets / ${c.cssRules} rules / ${c.selectors} selectors  ×  ${c.domNodes} DOM nodes`;
    lines.push(
      heavy
        ? `  ${p.yellow(body)}${p.yellow("  (large selector×DOM product — PERF_CSS=1 to see the costly selectors)")}`
        : `  ${p.dim(body)}`,
    );
  }
  if (report.media) {
    const m = report.media;
    lines.push(`  ${p.dim(`media  ${m.imageCount} images / ${m.imageKB}KB`)}`);
    for (const o of m.oversized.slice(0, 5)) {
      lines.push(
        `      ${p.yellow(`oversized ${o.overFetch}×`)}  ${o.naturalPx} shown ${o.renderedPx}  ${o.kb}KB  ${p.dim(shortenUrl(o.url))}`,
      );
    }
    for (const u of m.uncompressed.slice(0, 5)) {
      lines.push(
        `      ${p.yellow(`uncompressed ${u.kb}KB`)} (ratio ${u.ratio} [${u.type}])  ${p.dim(shortenUrl(u.url))}`,
      );
    }
  }
  if (report.coverage) {
    const cov = (label: string, c: CoverageReport) => {
      if (c.totalBytes === 0) return;
      lines.push(`  ${p.dim(`${label}  ${c.usedPct}% used  (${kb(c.usedBytes)}/${kb(c.totalBytes)}KB)`)}`);
      // chunks the scenario barely touched — split too coarse / shipped needlessly
      for (const f of c.files) {
        if (f.totalBytes < 5_000) continue; // ignore tiny files
        if (f.usedPct >= 40) continue;
        lines.push(
          `      ${p.yellow(`${String(f.usedPct).padStart(5)}% used`)}  ${kb(f.totalBytes - f.usedBytes)}KB unused  ${p.dim(shortenUrl(f.url))}`,
        );
      }
    };
    lines.push(`  ${p.bold("coverage")} ${p.dim("(PERF_COV — scenario-wide)")}`);
    cov("js ", report.coverage.js);
    cov("css", report.coverage.css);
  }
  lines.push(
    p.dim(
      `  total network ${report.network.totalRequests} reqs / ${report.network.totalEncodedKB}KB` +
        (report.network.fromCacheCount > 0 ? `  (${report.network.fromCacheCount} from cache)` : ""),
    ),
  );
  const gtp = report.network.thirdParty;
  if (gtp.requestCount > 0) {
    const share = report.network.totalEncodedKB
      ? Math.round((gtp.encodedKB / report.network.totalEncodedKB) * 100)
      : 0;
    lines.push(
      p.dim(
        `    third-party ${gtp.requestCount} reqs / ${gtp.encodedKB}KB (${share}% of bytes) across ${gtp.byDomain.length} domains`,
      ),
    );
  }

  // Why requests were late or slow (CDP per-request detail); see networkFindings.
  const nf = report.networkFindings;
  if (nf) {
    const inSpan = (span: string | undefined) => (span != null ? p.dim(`  in ${span}`) : "");
    lines.push(`  ${p.bold("request findings")}`);
    const lp = nf.lcpLowPriority;
    if (lp) {
      const from = priorityRank(lp.initialPriority);
      const to = priorityRank(lp.finalPriority);
      const verb = from != null && to != null && to < from ? "lowered" : "raised";
      const changed = lp.finalPriority !== lp.initialPriority ? ` (${verb} to ${lp.finalPriority})` : "";
      const cached = lp.fromCache ? " (served from cache this run)" : "";
      lines.push(`    ${p.yellow(`lcp image requested at ${lp.initialPriority} priority${changed}${cached}`)}  ${p.dim(shortenUrl(lp.url))}`);
    }
    for (const q of nf.connectionQueued ?? []) {
      lines.push(
        `    ${p.yellow(`queued ${q.queueMs}ms on ${q.protocol} behind ${q.inFlight} in-flight requests to ${q.origin}`)}  ${p.dim(shortenUrl(q.url))}${inSpan(q.span)}`,
      );
    }
    for (const s of nf.serverTime ?? []) {
      const parts = s.serverTiming
        .map((e) => `${e.name}${e.durationMs != null ? `=${round(e.durationMs)}ms` : ""}${e.description ? ` (${e.description})` : ""}`)
        .join(", ");
      const wait = s.waitMs != null ? `, wait ${s.waitMs}ms` : "";
      lines.push(`    ${p.dim(`server-timing ${shortenUrl(s.url)} ${s.durationMs != null ? `${s.durationMs}ms total` : "unfinished"}${wait}`)}  ${parts}${inSpan(s.span)}`);
    }
  }

  // What to change in how the responses are delivered (see networkAudit).
  // The LCP-priority and HTTP/1.x advice repeat a request finding above.
  const advice = (report.networkAudit?.advice ?? []).filter((a) => a.kind !== "lcp-priority" && a.kind !== "http2");
  if (advice.length > 0) {
    lines.push(`  ${p.bold("network advice")}`);
    for (const a of advice) {
      const cost = [a.ms > 0 ? `${a.ms}ms` : "", a.kb > 0 ? `${a.kb}KB` : ""].filter(Boolean).join(" ");
      const reqs = `${a.requestCount} req${a.requestCount === 1 ? "" : "s"}`;
      lines.push(`    ${p.yellow(a.kind.padEnd(13))} ${a.origin}  ${cost}  ${reqs}  ${p.dim(shortenUrl(a.urls[0] ?? ""))}`);
    }
  }

  // ── alerts (always loud) ───────────────────────────────────────────────────
  const violations = checkBudgets(report);
  for (const vv of violations) {
    lines.push(`  ${p.red(`! budget: ${vv}`)}`);
  }
  if (report.collectorMissing) {
    lines.push(
      `  ${p.red("! in-page collector did not run — vitals / cpu / render are missing.")}` +
        p.red(
          " Navigate with page.goto while a session is open: page.setContent does not trigger init scripts," +
            " and a document loaded after the page's last session finished has no collector" +
            " (or install collectorInitScript() at context level with installCollector: false).",
        ),
    );
  }
  if (report.clockPatched) {
    lines.push(
      `  ${p.yellow("! performance.now was patched before the collector ran (clock-skew?): span timing may be skewed.")}` +
        p.yellow(" Install collectorInitScript() at context level before the fault script."),
    );
  }
  if (report.glRenderer && /swiftshader/i.test(report.glRenderer)) {
    lines.push(
      `  ${p.yellow("! software GL (SwiftShader): GPU / render numbers are NOT real hardware. Use PERF_GPU=1.")}`,
    );
  }
  if (report.pageErrors && report.pageErrors.length > 0) {
    lines.push(
      `  ${p.red(`! ${report.pageErrors.length} page error(s) during measurement — results may be invalid:`)}`,
    );
    for (const e of report.pageErrors.slice(0, 3)) {
      lines.push(`      ${p.red(e.split("\n")[0])}`);
    }
  }
  // eslint-disable-next-line no-console
  console.log(lines.join("\n"));
}
