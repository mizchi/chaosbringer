// ---------------------------------------------------------------------------
// Browser-side collector (injected at document-start via addInitScript).
// Stringified and run inside the page, so it must be fully self-contained — no
// imports may appear inside browserCollector's body.
//
// Entries are buffered in performance.now() time. The node side DRAINS them
// (moves them out, together with this document's timeOrigin) at every span
// boundary and converts them to epoch ms, so a navigation — which recreates the
// store — no longer loses the earlier documents' data. The remainder of an
// unloading document is pushed to node on pagehide / visibilitychange→hidden
// through the `__lbEmit` CDP binding (Runtime.addBinding), when installed.
// Long tasks are also kept in a never-drained per-document log for in-page
// readers (PerfStore.longTaskLog / lastLongTaskEnd).
// ---------------------------------------------------------------------------

export interface BrowserMetric {
  name: string;
  value: number;
  rating: string;
  attribution?: Record<string, unknown>;
}

/** One soft navigation as the collector drains it. */
export interface SoftNavigationRaw {
  /** PerformanceEntry.navigationId of the soft navigation */
  navigationId: number;
  /** the URL navigated to */
  url: string;
  /** ms from the document's timeOrigin: the interaction that started it */
  startTime: number;
  /** FCP, LCP, INP, CLS of this soft navigation, as web-vitals measures them from its start */
  vitals: Record<string, BrowserMetric>;
}

export interface LongTaskEntry {
  start: number;
  duration: number;
}
/**
 * One PerformanceScriptTiming of a long animation frame, copied as plain
 * strings and numbers (the live object holds a Window). Strings are cut to
 * 300 chars. A missing value reads as "" or 0.
 */
export interface LoafScript {
  sourceURL: string;
  sourceFunctionName: string;
  invoker: string;
  invokerType: string;
  duration: number;
  forcedStyleAndLayoutDuration: number;
}
/**
 * Numbers-only timing of one script of a long animation frame. One per script
 * (uncapped), in browser order, so the interaction join can window them.
 */
export interface LoafScriptTiming {
  /** doc-relative */
  startTime: number;
  /** doc-relative, 0 when missing */
  executionStart: number;
  duration: number;
  pauseDuration: number;
  forcedStyleAndLayoutDuration: number;
  /** index into LoafEntry.scripts when this script is one of the kept 5 */
  kept?: number;
}
export interface LoafEntry {
  start: number;
  duration: number;
  blocking: number;
  /** up to 5 of the frame's longest scripts, longest first; absent when it reported none */
  scripts?: LoafScript[];
  /**
   * Sum of forcedStyleAndLayoutDuration over ALL of the frame's scripts (not
   * just the kept ones); present when the frame reported at least one script.
   */
  forcedLayout?: number;
  /** when the frame's render phase began; present only when > 0 */
  renderStart?: number;
  /** when the frame's style and layout began; present only when > 0 */
  styleAndLayoutStart?: number;
  /** every script of the frame, browser order; absent when it reported none */
  scriptTimings?: LoafScriptTiming[];
}
export interface MeasureEntry {
  name: string;
  start: number;
  duration: number;
  detail: unknown;
}
export interface EventEntry {
  start: number;
  duration: number;
  type: string;
  processingStart: number;
  processingEnd: number;
}

/** A layout-shift entry (Layout Instability API) with its sources' rects. */
export interface LayoutShiftEntry {
  start: number;
  value: number;
  /** true when the shift followed input within 500 ms (excluded from CLS) */
  hadRecentInput: boolean;
  /** up to 5 shifted nodes (the browser's pick): selector + [x, y, w, h] rects */
  sources: Array<{
    selector: string | null;
    prev: [number, number, number, number];
    cur: [number, number, number, number];
  }>;
}

/**
 * What one drain() returns: everything buffered since the previous drain, in
 * this document's performance.now() time, plus the document's identity. Entries
 * are MOVED out of the store, so no entry is ever delivered twice. `vitals` is
 * the document's latest value per metric (last-write-wins; not cleared).
 */
export interface DrainPayload {
  timeOrigin: number;
  url: string;
  vitals: Record<string, BrowserMetric>;
  longTasks: LongTaskEntry[];
  loaf: LoafEntry[];
  measures: MeasureEntry[];
  events: EventEntry[];
  frames: number[];
  layoutShifts?: LayoutShiftEntry[];
  /** PerformanceObserver.supportedEntryTypes includes "layout-shift" */
  layoutShiftSupported?: boolean;
  /** PerformanceNavigationTiming.type of this document */
  navigationType?: string;
  /** PerformanceNavigationTiming.name: the URL this document was navigated to */
  navigationUrl?: string;
  /** PerformanceNavigationTiming.activationStart, only when > 0 (a prerendered page that was activated) */
  activationStart?: number;
  /**
   * web-vitals' metrics of each soft navigation (a same-document route change
   * the browser attributed to an interaction), latest 50, in the order they
   * started. Absent when the browser reports no soft navigations.
   */
  softNavigations?: SoftNavigationRaw[];
  /**
   * true when performance.now was already replaced by page JS (not native) when
   * the collector was installed — e.g. a clock-skew init script ran first — so
   * span epochs of this document are on the patched clock.
   */
  clockPatched?: boolean;
}

export interface PerfStore {
  /** idempotency marker: set by this collector, so a second injection is a no-op */
  __lb?: true;
  vitals: Record<string, BrowserMetric>;
  /**
   * Long tasks observed since the previous drain(), which moves them out. In
   * the top document of a page with a session's emit binding, that happens at
   * every observer callback, so this is almost always empty there: in-page
   * code reads `longTaskLog` / `lastLongTaskEnd` instead.
   */
  longTasks: LongTaskEntry[];
  /**
   * This document's long tasks in the order they were observed (by the
   * observer callback and by flush() alike): the same entry objects as
   * `longTasks`, which drain() never moves. For in-page readers, such as
   * chaosbringer's TBT read. Bounded: past 10000 entries the oldest is
   * dropped. Main-thread long tasks each last over 50 ms and do not overlap,
   * so back-to-back 51 ms tasks report about 18 a second: the cap is about
   * 9 minutes of nothing but long tasks, at about 48 bytes an entry. A page
   * load's read is bounded by its navigation timeout, about 550 entries at
   * 30 s. Absent on collectors older than this field.
   */
  longTaskLog?: LongTaskEntry[];
  /**
   * start + duration (this document's timeline) of the latest-ending long
   * task observed, null before the first. drain() never resets it, and it
   * does not depend on `longTaskLog`'s cap: a settle probe's long-task gate
   * reads it in O(1). Absent on collectors older than this field.
   */
  lastLongTaskEnd?: number | null;
  /**
   * Long animation frames since the previous drain(); each carries up to 5
   * scripts (LoafEntry.scripts). This, `longTasks`,
   * `measures` and `events` are each bounded to the latest 10000 entries (as
   * many as `longTaskLog` keeps), and `frames` to the latest 36000 (about 10
   * minutes at 60 Hz). A session's drains keep them short; the bounds only
   * matter while nothing drains them (no session is open, or the store is
   * detached).
   */
  loaf: LoafEntry[];
  measures: MeasureEntry[];
  /** Event Timing entries for real interactions (interactionId > 0) */
  events: EventEntry[];
  /**
   * Layout Instability entries since the previous drain(), bounded to the
   * latest 10000 like `loaf`. Absent on collectors older than this field.
   */
  layoutShifts?: LayoutShiftEntry[];
  /** requestAnimationFrame timestamps (DOMHighResTimeStamp) — frame cadence */
  frames: number[];
  /** drain pending PerformanceObserver records into the store (see flush below) */
  flush?: () => void;
  /** flush, then move every buffered entry out (see DrainPayload) */
  drain?: () => DrainPayload;
  /**
   * Start the rAF frame probe if it is not running yet (idempotent). The
   * collector starts it itself unless it was installed with `frames: false`;
   * PerfController.begin() calls this so a span always gets frame cadence.
   */
  startFrames?: () => void;
  /**
   * Stop pushing this document's records to node (the emit binding) and stop
   * the rAF frame probe; records keep accumulating in the store, bounded, for
   * a later drain(). `finish()` of the last session on a page calls it, so
   * a page that outlives its sessions no longer has its records moved out
   * into a binding nobody reads. Absent on collectors older than this field.
   */
  detach?: () => void;
  /** Undo detach(): emit again (the frame probe restarts at the next span). */
  attach?: () => void;
  /**
   * Epoch ms from the performance.now / timeOrigin captured when the collector
   * was installed — immune to later monkey-patching of performance.now / Date
   * (e.g. chaosbringer's clock-skew runtime fault).
   */
  now?: () => number;
}

export interface PerfWindow {
  webVitals?: {
    onLCP: (cb: (m: BrowserMetric) => void, opts?: object) => void;
    onCLS: (cb: (m: BrowserMetric) => void, opts?: object) => void;
    onINP: (cb: (m: BrowserMetric) => void, opts?: object) => void;
    onTTFB: (cb: (m: BrowserMetric) => void, opts?: object) => void;
    onFCP: (cb: (m: BrowserMetric) => void, opts?: object) => void;
  };
  __perf?: PerfStore;
  /** CDP binding installed by startSession (Runtime.addBinding) */
  __lbEmit?: (payload: string) => void;
}

export interface CollectorOptions {
  /**
   * Start the rAF frame probe at install (default true). false installs the
   * observers only; the probe then starts on the first store.startFrames(),
   * so an always-on collector adds no per-frame callback to pages nobody
   * measures.
   */
  frames?: boolean;
  /**
   * Also measure each soft navigation's vitals (default false): web-vitals'
   * callbacks are registered a second time with reportSoftNavs, which adds
   * their event listeners to the page and so moves `jsEventListeners`.
   */
  softNavigations?: boolean;
}

export function browserCollector(opts?: CollectorOptions) {
  const w = window as unknown as PerfWindow;
  // Idempotent: a second injection into the same document (e.g. context-level
  // collectorInitScript() plus a page-level one) must not double-register.
  if (w.__perf && w.__perf.__lb) return;

  // Capture the native clock before any later init script can patch it.
  const timeOrigin = performance.timeOrigin;
  const perfNow = performance.now.bind(performance);
  let clockPatched = false;
  try {
    clockPatched = !/\[native code\]/.test(
      Function.prototype.toString.call(performance.now),
    );
  } catch {
    /* toString unavailable: assume native */
  }

  // Inside the function, not at module scope: it is serialized into the page.
  const LONG_TASK_LOG_MAX = 10000;
  // See PerfStore.frames / loaf for these bounds.
  const FRAMES_MAX = 36000;
  const BUFFER_MAX = 10000;
  // LoAF scripts kept per frame, and the longest string kept per field.
  const LOAF_SCRIPTS_MAX = 5;
  const LOAF_STR_MAX = 300;
  const str = (v: unknown) => (typeof v === "string" ? v.slice(0, LOAF_STR_MAX) : "");
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const bound = (a: unknown[], max: number) => {
    if (a.length > max) a.splice(0, a.length - max);
  };
  let detached = false;
  const longTaskLog: LongTaskEntry[] = [];
  const layoutShifts: LayoutShiftEntry[] = [];
  const store: PerfStore = {
    __lb: true,
    vitals: {},
    longTasks: [],
    longTaskLog,
    lastLongTaskEnd: null,
    loaf: [],
    measures: [],
    events: [],
    layoutShifts,
    frames: [],
  };
  w.__perf = store;
  store.now = () => timeOrigin + perfNow();

  // Record frame cadence with a self-rescheduling rAF. Each callback just pushes
  // a timestamp (negligible work), so the gap between frames reflects the page's
  // own jank, not the probe. A gap >> 16.7ms means dropped frames. drain()
  // moves the frames out at every span boundary; detach() stops the probe.
  let framesStarted = false;
  let frameHandle = 0;
  const onFrame = (t: number) => {
    if (!framesStarted) return;
    if (store.frames.push(t) > FRAMES_MAX) store.frames.shift();
    frameHandle = requestAnimationFrame(onFrame);
  };
  store.startFrames = () => {
    if (framesStarted) return;
    framesStarted = true;
    frameHandle = requestAnimationFrame(onFrame);
  };
  store.detach = () => {
    detached = true;
    if (framesStarted) {
      framesStarted = false;
      cancelAnimationFrame(frameHandle);
    }
  };
  store.attach = () => {
    detached = false;
  };
  if (!opts || opts.frames !== false) store.startFrames();

  const record = (m: BrowserMetric) => {
    store.vitals[m.name] = m;
  };
  const wv = w.webVitals;
  if (wv) {
    wv.onLCP(record, { reportAllChanges: true });
    wv.onCLS(record, { reportAllChanges: true });
    wv.onINP(record, { reportAllChanges: true });
    wv.onTTFB(record);
    wv.onFCP(record);
  }
  // Soft navigations: a second set of callbacks, as web-vitals advises, so the
  // page's own vitals above keep measuring as before (with reportSoftNavs they
  // would be finalized at the first soft navigation). TTFB is 0 for one.
  const SOFT_NAV_MAX = 50;
  const softNavs = new Map<number, { url: string; startTime: number; vitals: Record<string, BrowserMetric> }>();
  const softNavSupported =
    (PerformanceObserver as unknown as { supportedEntryTypes?: readonly string[] }).supportedEntryTypes?.includes(
      "soft-navigation",
    ) === true;
  const softNavOn = !!wv && softNavSupported && opts?.softNavigations === true;
  const softNav = (id: number, url: unknown, startTime: unknown) => {
    let nav = softNavs.get(id);
    if (!nav) {
      nav = { url: typeof url === "string" ? url : "", startTime: typeof startTime === "number" ? startTime : 0, vitals: {} };
      softNavs.set(id, nav);
      if (softNavs.size > SOFT_NAV_MAX) softNavs.delete(softNavs.keys().next().value!);
    }
    return nav;
  };
  // The soft-navigation entry itself, read by flush() too: web-vitals' own
  // observer callbacks run asynchronously, so a route change right before the
  // final drain could otherwise miss its FCP. Same formula as web-vitals.
  const drainSoftNav = (entries: PerformanceEntryList) => {
    for (const e of entries as unknown as Array<{ navigationId?: unknown; name: string; startTime: number; presentationTime?: number; paintTime?: number }>) {
      if (typeof e.navigationId !== "number") continue;
      const nav = softNav(e.navigationId, e.name, e.startTime);
      if (nav.vitals.FCP) continue;
      const value = Math.max((e.presentationTime || e.paintTime || 0) - e.startTime, 0);
      nav.vitals.FCP = { name: "FCP", value, rating: value <= 1800 ? "good" : value <= 3000 ? "needs-improvement" : "poor" };
    }
  };
  if (softNavOn) {
    const recordSoft = (m: BrowserMetric) => {
      const s = m as BrowserMetric & {
        navigationType?: unknown;
        navigationId?: unknown;
        navigationURL?: unknown;
        navigationStartTime?: unknown;
      };
      if (s.navigationType !== "soft-navigation" || typeof s.navigationId !== "number") return;
      softNav(s.navigationId, s.navigationURL, s.navigationStartTime).vitals[m.name] = m;
    };
    const soft = { reportAllChanges: true, reportSoftNavs: true };
    wv.onLCP(recordSoft, soft);
    wv.onCLS(recordSoft, soft);
    wv.onINP(recordSoft, soft);
    wv.onFCP(recordSoft, { reportSoftNavs: true });
  }

  // Handlers are shared between the observer callback and flush(): PerformanceObserver
  // callbacks fire asynchronously, so a long task at the very end of a span would be
  // missed if we read the store before the callback runs. flush() drains takeRecords()
  // right before the node side reads, fixing per-span attribution retroactively
  // (spans are matched by time window, not by arrival order).
  // A long task also goes to the never-drained log and raises the last end:
  // both paths come through here, so a record a reader's flush() pulls in
  // counts at once, and the next emit or drain still delivers it to node once.
  const drainLongTask = (entries: PerformanceEntryList) => {
    for (const e of entries) {
      const task = { start: e.startTime, duration: e.duration };
      store.longTasks.push(task);
      if (longTaskLog.push(task) > LONG_TASK_LOG_MAX) longTaskLog.shift();
      const end = task.start + task.duration;
      const last = store.lastLongTaskEnd;
      if (last === null || last === undefined || end > last) store.lastLongTaskEnd = end;
    }
    bound(store.longTasks, BUFFER_MAX);
  };
  const drainLoaf = (entries: PerformanceEntryList) => {
    for (const e of entries) {
      const loaf = e as PerformanceEntry & {
        blockingDuration?: number;
        renderStart?: number;
        styleAndLayoutStart?: number;
        scripts?: ArrayLike<Record<string, unknown>>;
      };
      const entry: LoafEntry = {
        start: loaf.startTime,
        duration: loaf.duration,
        blocking: loaf.blockingDuration ?? 0,
      };
      // 0 means the frame did not render: leave the field absent.
      const renderStart = num(loaf.renderStart);
      if (renderStart > 0) entry.renderStart = renderStart;
      const styleAndLayoutStart = num(loaf.styleAndLayoutStart);
      if (styleAndLayoutStart > 0) entry.styleAndLayoutStart = styleAndLayoutStart;
      const raw = Array.from(loaf.scripts ?? []);
      if (raw.length > 0) {
        const scripts = raw.map((s) => ({
          sourceURL: str(s.sourceURL),
          sourceFunctionName: str(s.sourceFunctionName),
          invoker: str(s.invoker),
          invokerType: str(s.invokerType),
          duration: num(s.duration),
          forcedStyleAndLayoutDuration: num(s.forcedStyleAndLayoutDuration),
        }));
        // Every script, numbers only, in browser order: the interaction join
        // windows these; the capped named list below is for display.
        const timings: LoafScriptTiming[] = raw.map((s) => ({
          startTime: num(s.startTime),
          executionStart: num(s.executionStart),
          duration: num(s.duration),
          pauseDuration: num(s.pauseDuration),
          forcedStyleAndLayoutDuration: num(s.forcedStyleAndLayoutDuration),
        }));
        // Summed over every script, before the cut to the longest few.
        entry.forcedLayout = scripts.reduce((a, s) => a + s.forcedStyleAndLayoutDuration, 0);
        const order = scripts
          .map((_, i) => i)
          .sort((a, b) => scripts[b].duration - scripts[a].duration)
          .slice(0, LOAF_SCRIPTS_MAX);
        order.forEach((i, k) => {
          timings[i].kept = k;
        });
        entry.scripts = order.map((i) => scripts[i]);
        entry.scriptTimings = timings;
      }
      store.loaf.push(entry);
    }
    bound(store.loaf, BUFFER_MAX);
  };
  const drainMeasure = (entries: PerformanceEntryList) => {
    for (const e of entries) {
      const measure = e as PerformanceEntry & { detail?: unknown };
      const detail = measure.detail;
      // Only our own spans (the __lbSpan sentinel) — skip framework measures
      // (React Mount/Update, etc.). detail is read here because toJSON() omits it.
      if (
        !detail ||
        typeof detail !== "object" ||
        (detail as { __lbSpan?: unknown }).__lbSpan !== true
      ) {
        continue;
      }
      store.measures.push({
        name: measure.name,
        start: measure.startTime,
        duration: measure.duration,
        detail,
      });
    }
    bound(store.measures, BUFFER_MAX);
  };

  // Event Timing: only interactionId>0 entries are real interactions (click,
  // keydown, pointerup, …). duration is input→next-paint (8ms-bucketed); split
  // into input delay / processing / presentation at aggregation.
  type EventTimingLike = PerformanceEntry & {
    processingStart: number;
    processingEnd: number;
    interactionId?: number;
  };
  const drainEvent = (entries: PerformanceEntryList) => {
    for (const e of entries) {
      const pe = e as EventTimingLike;
      if (!pe.interactionId) continue;
      store.events.push({
        start: pe.startTime,
        duration: pe.duration,
        type: pe.name,
        processingStart: pe.processingStart,
        processingEnd: pe.processingEnd,
      });
    }
    bound(store.events, BUFFER_MAX);
  };

  // Layout Instability: one entry per shifting frame, with up to 5 source
  // nodes. The selector is computed here because nodes cannot cross to node.
  type RectLike = { x: number; y: number; width: number; height: number };
  type NodeLike = {
    nodeType?: number;
    localName?: string;
    id?: string;
    classList?: ArrayLike<string>;
    parentElement?: NodeLike | null;
  };
  type LayoutShiftLike = PerformanceEntry & {
    value: number;
    hadRecentInput: boolean;
    sources?: ReadonlyArray<{
      node: NodeLike | null;
      previousRect: RectLike;
      currentRect: RectLike;
    }>;
  };
  const toRect = (r: RectLike): [number, number, number, number] => [r.x, r.y, r.width, r.height];
  const selectorOf = (n: NodeLike | null | undefined): string | null => {
    const el = n && n.nodeType !== 1 ? n.parentElement : n;
    if (!el || !el.localName) return null;
    let s = el.localName;
    if (el.id) s += `#${el.id}`;
    const cls = el.classList ? Array.prototype.slice.call(el.classList, 0, 2) : [];
    if (cls.length) s += `.${cls.join(".")}`;
    return s.slice(0, 80);
  };
  const drainLayoutShift = (entries: PerformanceEntryList) => {
    for (const e of entries) {
      const ls = e as LayoutShiftLike;
      layoutShifts.push({
        start: ls.startTime,
        value: ls.value,
        hadRecentInput: !!ls.hadRecentInput,
        sources: (ls.sources ?? []).map((src) => ({
          selector: selectorOf(src.node),
          prev: toRect(src.previousRect),
          cur: toRect(src.currentRect),
        })),
      });
    }
    bound(layoutShifts, BUFFER_MAX);
  };
  let layoutShiftSupported = false;
  try {
    const types = (PerformanceObserver as unknown as { supportedEntryTypes?: readonly string[] })
      .supportedEntryTypes;
    layoutShiftSupported = Array.isArray(types) && types.includes("layout-shift");
  } catch {
    /* PerformanceObserver missing */
  }

  // Set below, in the top-level document with the emit binding: push what an
  // observer just recorded to node right away rather than only at pagehide.
  let onRecorded: (() => void) | undefined;
  const observers: PerformanceObserver[] = [];
  const observe = (
    drain: (e: PerformanceEntryList) => void,
    init: PerformanceObserverInit,
  ) => {
    try {
      const obs = new PerformanceObserver((list) => {
        drain(list.getEntries());
        if (onRecorded) onRecorded();
      });
      obs.observe(init);
      observers.push(obs);
    } catch {
      /* entry type unsupported */
    }
  };

  observe(drainLongTask, { type: "longtask", buffered: true });
  observe(drainLoaf, {
    type: "long-animation-frame",
    buffered: true,
  } as PerformanceObserverInit);
  observe(drainMeasure, { type: "measure", buffered: true });
  observe(drainEvent, {
    type: "event",
    buffered: true,
    durationThreshold: 16,
  } as PerformanceObserverInit);
  // Goes through observe() so it also triggers onRecorded (an emit). Trade-off:
  // Chromium 153 drops binding calls from an unloading document, so shifts
  // right before a navigation would be lost if they waited for pagehide.
  // Shift callbacks are batched per frame, and a drain payload with nothing
  // else buffered is small: an accepted cost on continuously shifting pages.
  observe(drainLayoutShift, { type: "layout-shift", buffered: true });
  if (softNavOn) observe(drainSoftNav, { type: "soft-navigation", buffered: true } as PerformanceObserverInit);

  store.flush = () => {
    for (const obs of observers) {
      const records = obs.takeRecords();
      if (records.length === 0) continue;
      const type = records[0].entryType;
      if (type === "longtask") drainLongTask(records);
      else if (type === "long-animation-frame") drainLoaf(records);
      else if (type === "measure") drainMeasure(records);
      else if (type === "event" || type === "first-input") drainEvent(records);
      else if (type === "layout-shift") drainLayoutShift(records);
      else if (type === "soft-navigation") drainSoftNav(records);
    }
  };

  // Keep only JSON-safe primitive attribution fields: that is all the report
  // keeps (pickAttribution), and it makes the payload safe to JSON.stringify
  // (raw attribution holds PerformanceEntry / DOM references).
  const plainVitals = (vitals: Record<string, BrowserMetric> = store.vitals): Record<string, BrowserMetric> => {
    const out: Record<string, BrowserMetric> = {};
    for (const name of Object.keys(vitals)) {
      const m = vitals[name];
      const attribution: Record<string, unknown> = {};
      const src = m.attribution;
      if (src && typeof src === "object") {
        for (const k of Object.keys(src)) {
          const v = src[k];
          const t = typeof v;
          if (t === "string" || t === "number" || t === "boolean") attribution[k] = v;
        }
        // web-vitals' INP longestScript holds a PerformanceScriptTiming (and
        // through it a Window): copy the parts the report keeps as primitives.
        const ls = (src as { longestScript?: unknown }).longestScript;
        if (ls && typeof ls === "object") {
          const l = ls as { entry?: Record<string, unknown>; subpart?: unknown; intersectingDuration?: unknown };
          const se = l.entry && typeof l.entry === "object" ? l.entry : {};
          attribution.longestScriptSource = str(se.sourceURL);
          attribution.longestScriptFunction = str(se.sourceFunctionName);
          attribution.longestScriptInvoker = str(se.invoker);
          attribution.longestScriptInvokerType = str(se.invokerType);
          attribution.longestScriptDuration = num(se.duration);
          attribution.longestScriptIntersectingDuration = num(l.intersectingDuration);
          attribution.longestScriptSubpart = str(l.subpart);
        }
      }
      out[name] = { name: m.name, value: m.value, rating: m.rating, attribution };
    }
    return out;
  };

  // Read at drain time: the entry's type and activationStart are set from the
  // start, and a document restored from the bfcache keeps its original entry.
  const navigationEntry = (): { navigationType?: string; navigationUrl?: string; activationStart?: number } => {
    try {
      const n = performance.getEntriesByType("navigation")[0] as
        | { type?: unknown; name?: unknown; activationStart?: unknown }
        | undefined;
      if (!n) return {};
      return {
        ...(typeof n.type === "string" ? { navigationType: n.type } : {}),
        ...(typeof n.name === "string" && n.name ? { navigationUrl: n.name } : {}),
        ...(typeof n.activationStart === "number" && n.activationStart > 0 ? { activationStart: n.activationStart } : {}),
      };
    } catch {
      return {};
    }
  };

  store.drain = () => {
    if (store.flush) store.flush();
    return {
      ...navigationEntry(),
      timeOrigin,
      url: location.href,
      vitals: plainVitals(),
      longTasks: store.longTasks.splice(0),
      loaf: store.loaf.splice(0),
      measures: store.measures.splice(0),
      events: store.events.splice(0),
      layoutShifts: layoutShifts.splice(0),
      layoutShiftSupported,
      frames: store.frames.splice(0),
      clockPatched,
      ...(softNavs.size > 0
        ? {
            softNavigations: [...softNavs].map(([navigationId, n]) => ({
              navigationId,
              url: n.url,
              startTime: n.startTime,
              vitals: plainVitals(n.vitals),
            })),
          }
        : {}),
    };
  };

  // Deliver the remainder of an unloading document to node synchronously via the
  // CDP binding. Only drain when the binding exists — otherwise the entries would
  // be moved out and lost. visibilitychange→hidden is where web-vitals finalizes
  // its values; its listeners were registered first (in the onXXX calls above),
  // so ours run after them. A double emit is harmless: drain() moves entries and
  // vitals are last-write-wins per document.
  //
  // Only the top-level document emits: page.addInitScript and the binding also
  // reach same-process iframes, whose unload would otherwise push the iframe's
  // own entries (long tasks are reported to every frame of the process) and
  // vitals into the accumulator as if it were a new top-level document. The
  // node-side drain() only evaluates in the main frame, so iframes contribute
  // nothing, as before.
  let isTop = false;
  try {
    isTop = window === window.top;
  } catch {
    /* cross-origin top access: we are not the top */
  }
  if (!isTop) return;
  // Gated on detach(): Runtime.removeBinding leaves __lbEmit a function here.
  const emit = () => {
    if (detached) return;
    const send = w.__lbEmit;
    if (typeof send !== "function" || !store.drain) return;
    try {
      send(JSON.stringify(store.drain()));
    } catch {
      /* binding gone mid-teardown */
    }
  };
  // Chromium 153 (Playwright 1.63) does not deliver the binding call an
  // unloading document makes: a long task followed by a navigation reached
  // node as nothing. So a long task, an animation frame, a span measure, an
  // interaction or a layout shift is also pushed as soon as its observer reports it, while the
  // document is alive; pagehide still sends whatever came after. That leaves
  // `longTasks` empty almost all the time, which is why in-page readers read
  // `longTaskLog` / `lastLongTaskEnd`.
  onRecorded = emit;
  addEventListener("pagehide", emit, { capture: true });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.visibilityState === "hidden") emit();
    },
    { capture: true },
  );
}
