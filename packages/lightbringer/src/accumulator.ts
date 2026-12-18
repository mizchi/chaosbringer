// ---------------------------------------------------------------------------
// Node-side accumulation of drained in-page entries. Pure (no Playwright): each
// DrainPayload is shifted to epoch ms with ITS OWN document's timeOrigin at merge
// time, so once merged, document identity no longer matters for time — spans are
// matched purely by epoch window. Web-vitals are kept per document.
// ---------------------------------------------------------------------------
import type { BrowserMetric, DrainPayload, LoafScript, PerfStore, SoftNavigationRaw } from "./browser";
import type { EpochLoafScriptTiming } from "./analyze/interaction";
import type { EpochEvent } from "./analyze/vitals";
import type { EpochLayoutShift } from "./analyze/layout-shift";

export interface EpochLongTask {
  epochStart: number;
  duration: number;
}
export interface EpochLoaf {
  epochStart: number;
  duration: number;
  blocking: number;
  /** the frame's scripts as the collector kept them (LoafEntry.scripts); absent when none */
  scripts?: LoafScript[];
  /** LoafEntry.forcedLayout: forced style/layout over all the frame's scripts; absent when none */
  forcedLayout?: number;
  /** LoafEntry.renderStart in epoch ms; absent when 0 (frame did not render) / unreported */
  epochRenderStart?: number;
  /** LoafEntry.styleAndLayoutStart in epoch ms; absent when 0 / unreported */
  epochStyleAndLayoutStart?: number;
  /** every script's timings (uncapped, numbers only); absent when none */
  scriptTimings?: EpochLoafScriptTiming[];
}
/** A User Timing measure with startTime already in epoch ms. */
export interface EpochMeasure {
  name: string;
  startTime: number;
  duration: number;
  detail: unknown;
}
/** The latest web-vitals of one document (keyed by its timeOrigin). */
export interface DocumentVitalsRaw {
  url: string;
  timeOrigin: number;
  vitals: Record<string, BrowserMetric>;
  /** PerformanceNavigationTiming.type, when the collector read one */
  navigationType?: string;
  /** PerformanceNavigationTiming.name, the URL the document was navigated to */
  navigationUrl?: string;
  /** ms from timeOrigin; only for a prerendered page that was activated */
  activationStart?: number;
  /** this document's soft navigations, in start order (absent when none was reported) */
  softNavigations?: SoftNavigationRaw[];
}

/** Read-only view buildReport consumes. */
export interface AccumulatedEntries {
  longTasks: EpochLongTask[];
  loaf: EpochLoaf[];
  events: EpochEvent[];
  frames: number[];
  measures: EpochMeasure[];
  /** layout-shift entries in epoch ms (absent on hand-built entries) */
  layoutShifts?: EpochLayoutShift[];
  /** true once any document's collector reported "layout-shift" support */
  layoutShiftSupported?: boolean;
  /** one entry per document, ordered by timeOrigin (navigation order) */
  documents: DocumentVitalsRaw[];
}

export interface AccumulatorOptions {
  /**
   * Frames with an epoch before this are dropped on merge (frame cadence only
   * matters inside spans). Called on every merge; return -Infinity to keep all,
   * +Infinity to keep none. Default: keep all.
   */
  keepFramesFrom?: () => number;
}

export class PerfAccumulator implements AccumulatedEntries {
  readonly longTasks: EpochLongTask[] = [];
  readonly loaf: EpochLoaf[] = [];
  readonly events: EpochEvent[] = [];
  frames: number[] = [];
  readonly measures: EpochMeasure[] = [];
  readonly layoutShifts: EpochLayoutShift[] = [];
  layoutShiftSupported = false;
  readonly documents: DocumentVitalsRaw[] = [];
  /** true once any document reported a non-native performance.now (see DrainPayload.clockPatched) */
  clockPatched = false;
  private keepFramesFrom: () => number;
  /** timeOrigins of the documents ignoreDocument() left out */
  private readonly ignored = new Set<number>();

  constructor(opts: AccumulatorOptions = {}) {
    this.keepFramesFrom = opts.keepFramesFrom ?? (() => -Infinity);
  }

  /** Replace the frame-retention policy (PerfController installs its own). */
  setKeepFramesFrom(fn: () => number): void {
    this.keepFramesFrom = fn;
  }

  /** true once at least one document delivered a store (the collector ran). */
  get sawDocument(): boolean {
    return this.documents.length > 0;
  }

  /**
   * Drop every later payload of the document with this timeOrigin (see
   * SessionOptions.excludeCurrentDocument).
   */
  ignoreDocument(timeOrigin: number): void {
    this.ignored.add(timeOrigin);
  }

  /** Merge one drain. Tolerates missing arrays (older / partial payloads). */
  add(p: DrainPayload | null | undefined): void {
    if (!p || typeof p.timeOrigin !== "number") return;
    if (this.ignored.has(p.timeOrigin)) return;
    // The initial about:blank document of a new page (reached by a context-level
    // collectorInitScript) emits on its pagehide at the first goto. With nothing
    // but rAF frames in it, it is not a document the test observed.
    if (p.url === "about:blank" && isEmptyPayload(p)) return;
    if (p.clockPatched) this.clockPatched = true;
    if (p.layoutShiftSupported) this.layoutShiftSupported = true;
    const to = p.timeOrigin;
    for (const t of p.longTasks ?? [])
      this.longTasks.push({ epochStart: to + t.start, duration: t.duration });
    for (const l of p.loaf ?? [])
      this.loaf.push({
        epochStart: to + l.start,
        duration: l.duration,
        blocking: l.blocking,
        ...(l.scripts?.length ? { scripts: l.scripts } : {}),
        ...(l.forcedLayout !== undefined ? { forcedLayout: l.forcedLayout } : {}),
        ...(l.renderStart !== undefined ? { epochRenderStart: to + l.renderStart } : {}),
        ...(l.styleAndLayoutStart !== undefined ? { epochStyleAndLayoutStart: to + l.styleAndLayoutStart } : {}),
        ...(l.scriptTimings?.length
          ? {
              scriptTimings: l.scriptTimings.map((s) => ({
                epochStart: to + s.startTime,
                ...(s.executionStart > 0 ? { epochExecutionStart: to + s.executionStart } : {}),
                duration: s.duration,
                pauseDuration: s.pauseDuration,
                forcedStyleAndLayoutDuration: s.forcedStyleAndLayoutDuration,
                ...(s.kept !== undefined ? { kept: s.kept } : {}),
              })),
            }
          : {}),
      });
    for (const e of p.events ?? [])
      this.events.push({
        epochStart: to + e.start,
        duration: e.duration,
        type: e.type,
        start: e.start,
        processingStart: e.processingStart,
        processingEnd: e.processingEnd,
      });
    for (const s of p.layoutShifts ?? [])
      this.layoutShifts.push({
        epochStart: to + s.start,
        value: s.value,
        hadRecentInput: s.hadRecentInput,
        sources: s.sources,
      });
    for (const m of p.measures ?? [])
      this.measures.push({
        name: m.name,
        startTime: to + m.start,
        duration: m.duration,
        detail: m.detail,
      });
    const from = this.keepFramesFrom();
    for (const f of p.frames ?? []) {
      const epoch = to + f;
      if (epoch >= from) this.frames.push(epoch);
    }
    let doc = this.documents.find((d) => d.timeOrigin === to);
    if (!doc) {
      doc = { url: p.url, timeOrigin: to, vitals: {} };
      // Keep navigation order even when an unloading document's pagehide emit
      // arrives after its successor's first drain.
      const at = this.documents.findIndex((d) => d.timeOrigin > to);
      if (at < 0) this.documents.push(doc);
      else this.documents.splice(at, 0, doc);
    }
    if (p.url) doc.url = p.url;
    if (p.navigationType) doc.navigationType = p.navigationType;
    if (p.navigationUrl) doc.navigationUrl = p.navigationUrl;
    if (p.activationStart !== undefined) doc.activationStart = p.activationStart;
    Object.assign(doc.vitals, p.vitals ?? {});
    for (const s of p.softNavigations ?? []) {
      const navs = (doc.softNavigations ??= []);
      const known = navs.find((n) => n.navigationId === s.navigationId);
      if (known) Object.assign(known.vitals, s.vitals);
      else {
        navs.push({ ...s, vitals: { ...s.vitals } });
        navs.sort((a, b) => a.startTime - b.startTime);
      }
    }
  }

  /** Drop stored frames after `epoch` (the idle gap after the last closed span). */
  dropFramesAfter(epoch: number): void {
    this.frames = this.frames.filter((t) => t <= epoch);
  }

  /** The latest document by timeOrigin (the one the report's top-level `vitals` describe). */
  lastDocument(): DocumentVitalsRaw | undefined {
    return this.documents[this.documents.length - 1];
  }
}

function isEmptyPayload(p: DrainPayload): boolean {
  return (
    Object.keys(p.vitals ?? {}).length === 0 &&
    !p.longTasks?.length &&
    !p.loaf?.length &&
    !p.measures?.length &&
    !p.events?.length &&
    !p.layoutShifts?.length
  );
}

/**
 * Build accumulated entries from a single-document store snapshot (the pre-drain
 * `window.__perf` shape) — lets buildReport keep accepting the old arguments.
 */
export function accumulateSnapshot(
  raw: Pick<PerfStore, "vitals" | "longTasks" | "loaf" | "measures"> &
    Partial<Pick<PerfStore, "events" | "frames">>,
  timeOrigin: number,
  url = "",
): PerfAccumulator {
  const acc = new PerfAccumulator();
  acc.add({
    timeOrigin,
    url,
    vitals: raw.vitals,
    longTasks: raw.longTasks,
    loaf: raw.loaf,
    measures: raw.measures,
    events: raw.events ?? [],
    frames: raw.frames ?? [],
  });
  return acc;
}
