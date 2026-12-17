import { afterEach, describe, expect, it, vi } from "vitest";
import { browserCollector, type PerfWindow } from "./browser";
import { collectorInitScript } from "./session";

// browserCollector runs in the page, but it only touches a handful of globals.
// Stubbing them lets the frame-probe switch be checked without a browser; the
// full collector is exercised against Chromium in examples/*.spec.ts.
function installGlobals() {
  const win: PerfWindow & Record<string, unknown> = {};
  win.top = win;
  const rafCallbacks: Array<(t: number) => void> = [];
  vi.stubGlobal("window", win);
  vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => {
    rafCallbacks.push(cb);
    return rafCallbacks.length;
  });
  vi.stubGlobal(
    "PerformanceObserver",
    class {
      observe() {}
      takeRecords() {
        return [];
      }
    },
  );
  vi.stubGlobal("location", { href: "http://x.test/" });
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("document", { addEventListener: () => {}, visibilityState: "visible" });
  return { win, rafCallbacks };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("browserCollector frame probe", () => {
  it("starts the rAF probe at install by default", () => {
    const { rafCallbacks } = installGlobals();
    browserCollector();
    expect(rafCallbacks).toHaveLength(1);
  });

  it("frames: false defers the probe to startFrames(), which is idempotent", () => {
    const { win, rafCallbacks } = installGlobals();
    browserCollector({ frames: false });
    expect(rafCallbacks).toHaveLength(0);
    win.__perf?.startFrames?.();
    win.__perf?.startFrames?.();
    expect(rafCallbacks).toHaveLength(1);
    // The probe reschedules itself and records the timestamp.
    rafCallbacks[0](16);
    expect(win.__perf?.frames).toEqual([16]);
    expect(rafCallbacks).toHaveLength(2);
  });

  it("startFrames() on a default collector does not add a second probe", () => {
    const { win, rafCallbacks } = installGlobals();
    browserCollector();
    win.__perf?.startFrames?.();
    expect(rafCallbacks).toHaveLength(1);
  });
});

type Entry = { entryType: string; startTime: number; duration: number } & Record<string, unknown>;
type Payload = { longTasks: Array<{ start: number; duration: number }> };

// A PerformanceObserver stub on top of installGlobals(): a test delivers
// entries to one entry type's observer as the browser's callback would, or
// queues them for that observer's takeRecords(), which flush() reads.
function installObservers(emit?: (payload: string) => void, supported?: string[]) {
  const { win } = installGlobals();
  const observers = new Map<string, { cb: (list: { getEntries: () => Entry[] }) => void; queued: Entry[] }>();
  vi.stubGlobal(
    "PerformanceObserver",
    class {
      static supportedEntryTypes = supported;
      cb: (list: { getEntries: () => Entry[] }) => void;
      queued: Entry[] = [];
      constructor(cb: (list: { getEntries: () => Entry[] }) => void) {
        this.cb = cb;
      }
      observe(init: { type: string }) {
        observers.set(init.type, this);
      }
      takeRecords() {
        return this.queued.splice(0);
      }
    },
  );
  if (emit) win.__lbEmit = emit;
  const deliver = (type: string, entry: Entry) => observers.get(type)?.cb({ getEntries: () => [entry] });
  const longTask = (startTime: number, duration: number) =>
    deliver("longtask", { entryType: "longtask", startTime, duration });
  const queueLongTask = (startTime: number, duration: number) =>
    observers.get("longtask")?.queued.push({ entryType: "longtask", startTime, duration });
  const queue = (type: string, entry: Entry) => observers.get(type)?.queued.push(entry);
  const loaf = (startTime: number, duration: number) =>
    deliver("long-animation-frame", { entryType: "long-animation-frame", startTime, duration });
  return { win, deliver, longTask, queueLongTask, queue, loaf };
}

describe("browserCollector longTaskLog / lastLongTaskEnd", () => {
  it("keeps every long task in-page while the emit binding moves each to node once", () => {
    const sent: Payload[] = [];
    const { win, longTask } = installObservers((p) => sent.push(JSON.parse(p)));
    browserCollector({ frames: false });
    const store = win.__perf!;
    longTask(100, 200);
    expect(store.longTasks).toEqual([]);
    longTask(400, 70);
    // The binding emptied `longTasks` at each callback…
    expect(store.longTasks).toEqual([]);
    expect(sent.flatMap((p) => p.longTasks)).toEqual([
      { start: 100, duration: 200 },
      { start: 400, duration: 70 },
    ]);
    // …and the log and the last end still have them.
    expect(store.longTaskLog).toEqual([
      { start: 100, duration: 200 },
      { start: 400, duration: 70 },
    ]);
    expect(store.lastLongTaskEnd).toBe(470);
    // A later drain delivers nothing twice, and resets neither.
    expect(store.drain!().longTasks).toEqual([]);
    expect(store.longTaskLog).toHaveLength(2);
    expect(store.lastLongTaskEnd).toBe(470);
  });

  it("without the binding, longTasks and the log hold the same entry", () => {
    const { win, longTask } = installObservers();
    browserCollector({ frames: false });
    const store = win.__perf!;
    expect(store.lastLongTaskEnd).toBeNull();
    longTask(100, 200);
    expect(store.lastLongTaskEnd).toBe(300);
    expect(store.longTasks).toHaveLength(1);
    expect(store.longTaskLog![0]).toBe(store.longTasks[0]);
  });

  it("a record flush() takes counts at once and still reaches node exactly once", () => {
    const sent: Payload[] = [];
    const { win, longTask, queueLongTask } = installObservers((p) => sent.push(JSON.parse(p)));
    browserCollector({ frames: false });
    const store = win.__perf!;
    queueLongTask(100, 80);
    store.flush!();
    expect(store.longTasks).toEqual([{ start: 100, duration: 80 }]);
    expect(store.longTaskLog).toEqual([{ start: 100, duration: 80 }]);
    expect(store.lastLongTaskEnd).toBe(180);
    // flush() only moves records into the store: nothing was emitted.
    expect(sent).toEqual([]);
    longTask(300, 60);
    expect(sent.flatMap((p) => p.longTasks)).toEqual([
      { start: 100, duration: 80 },
      { start: 300, duration: 60 },
    ]);
    expect(store.lastLongTaskEnd).toBe(360);
  });

  it("another entry type's emit empties longTasks, not the log", () => {
    const sent: Payload[] = [];
    const { win, longTask, loaf } = installObservers((p) => sent.push(JSON.parse(p)));
    browserCollector({ frames: false });
    const store = win.__perf!;
    // Emitted at once with the binding; leave one in `longTasks` by delivering
    // it while the binding is away, as on a page whose session has not begun.
    delete win.__lbEmit;
    longTask(100, 200);
    expect(store.longTasks).toHaveLength(1);
    win.__lbEmit = (p) => sent.push(JSON.parse(p));
    loaf(400, 90);
    expect(store.longTasks).toEqual([]);
    expect(sent.flatMap((p) => p.longTasks)).toEqual([{ start: 100, duration: 200 }]);
    expect(store.longTaskLog).toEqual([{ start: 100, duration: 200 }]);
    expect(store.lastLongTaskEnd).toBe(300);
  });

  it("drops the oldest entry past 10000; the last end stays exact", () => {
    const { win, longTask } = installObservers(() => {});
    browserCollector({ frames: false });
    for (let i = 0; i < 10_001; i++) longTask(i * 60, 51);
    const log = win.__perf!.longTaskLog!;
    expect(log).toHaveLength(10_000);
    expect(log[0].start).toBe(60);
    expect(log[log.length - 1].start).toBe(10_000 * 60);
    expect(win.__perf!.lastLongTaskEnd).toBe(10_000 * 60 + 51);
  });

  it("the last end is the latest end, not the latest observed", () => {
    const { win, longTask } = installObservers();
    browserCollector({ frames: false });
    longTask(100, 400);
    longTask(200, 60);
    expect(win.__perf!.lastLongTaskEnd).toBe(500);
  });
});

describe("browserCollector LoAF scripts", () => {
  const script = (duration: number, extra: Record<string, unknown> = {}) => ({
    sourceURL: `http://x.test/s${duration}.js`,
    sourceFunctionName: `f${duration}`,
    invoker: "BUTTON#go.onclick",
    invokerType: "event-listener",
    duration,
    forcedStyleAndLayoutDuration: duration / 2,
    startTime: 1, // not kept
    window: {}, // not JSON-safe: must not be copied
    ...extra,
  });

  it("keeps the 5 longest scripts of a frame, longest first, as plain strings and numbers", () => {
    const { win, deliver } = installObservers();
    browserCollector({ frames: false });
    deliver("long-animation-frame", {
      entryType: "long-animation-frame",
      startTime: 10,
      duration: 120,
      blockingDuration: 70,
      scripts: [script(6), script(40), script(7), script(30), script(20), script(10), script(9)],
    } as unknown as Entry);
    const [entry] = win.__perf!.loaf;
    expect(entry.scripts!.map((s) => s.duration)).toEqual([40, 30, 20, 10, 9]);
    expect(entry.scripts![0]).toEqual({
      sourceURL: "http://x.test/s40.js",
      sourceFunctionName: "f40",
      invoker: "BUTTON#go.onclick",
      invokerType: "event-listener",
      duration: 40,
      forcedStyleAndLayoutDuration: 20,
    });
  });

  it("records forcedLayout over all of the frame's scripts, not just the kept ones", () => {
    const { win, deliver } = installObservers();
    browserCollector({ frames: false });
    const durations = [6, 40, 7, 30, 20, 10, 9];
    deliver("long-animation-frame", {
      entryType: "long-animation-frame",
      startTime: 10,
      duration: 120,
      scripts: durations.map((d) => script(d)),
    } as unknown as Entry);
    const [entry] = win.__perf!.loaf;
    expect(entry.scripts).toHaveLength(5);
    expect(entry.forcedLayout).toBe(durations.reduce((a, d) => a + d / 2, 0));
  });

  it("reads missing fields as '' / 0 and cuts long strings to 300 chars", () => {
    const { win, deliver } = installObservers();
    browserCollector({ frames: false });
    deliver("long-animation-frame", {
      entryType: "long-animation-frame",
      startTime: 10,
      duration: 80,
      scripts: [{ duration: 12, sourceURL: `data:text/javascript,${"x".repeat(1000)}` }],
    } as unknown as Entry);
    const e = win.__perf!.loaf[0];
    const s = e.scripts![0];
    expect(s.sourceURL).toHaveLength(300);
    expect(s).toMatchObject({ sourceFunctionName: "", invoker: "", invokerType: "", forcedStyleAndLayoutDuration: 0 });
    expect(e.forcedLayout).toBe(0);
  });

  it("leaves scripts and forcedLayout absent when the frame has none", () => {
    const { win, loaf, deliver } = installObservers();
    browserCollector({ frames: false });
    loaf(10, 90);
    deliver("long-animation-frame", { entryType: "long-animation-frame", startTime: 200, duration: 60, scripts: [] } as unknown as Entry);
    expect(win.__perf!.loaf.map((l) => "scripts" in l || "forcedLayout" in l)).toEqual([false, false]);
  });
});

describe("browserCollector LoAF timings", () => {
  const s = (startTime: number, duration: number, extra: Record<string, unknown> = {}) => ({
    sourceURL: `http://x.test/s${duration}.js`,
    sourceFunctionName: `f${duration}`,
    invoker: "BUTTON#go.onclick",
    invokerType: "event-listener",
    startTime,
    executionStart: startTime + 1,
    duration,
    pauseDuration: 0,
    forcedStyleAndLayoutDuration: 0,
    window: {},
    ...extra,
  });

  it("keeps every script's timing uncapped, in browser order, linking the kept 5 by index", () => {
    const { win, deliver } = installObservers();
    browserCollector({ frames: false });
    const durations = [6, 40, 7, 30, 20, 10, 9];
    deliver("long-animation-frame", {
      entryType: "long-animation-frame",
      startTime: 10,
      duration: 200,
      renderStart: 150,
      styleAndLayoutStart: 160,
      scripts: durations.map((d, i) => s(10 + i * 20, d, { pauseDuration: i, forcedStyleAndLayoutDuration: d / 2 })),
    } as unknown as Entry);
    const [e] = win.__perf!.loaf;
    expect(e.renderStart).toBe(150);
    expect(e.styleAndLayoutStart).toBe(160);
    expect(e.scriptTimings).toHaveLength(7);
    expect(e.scriptTimings![0]).toEqual({ startTime: 10, executionStart: 11, duration: 6, pauseDuration: 0, forcedStyleAndLayoutDuration: 3 });
    // kept order is longest first: 40 → 0, 30 → 1, 20 → 2, 10 → 3, 9 → 4
    expect(e.scriptTimings!.map((t) => t.kept)).toEqual([undefined, 0, undefined, 1, 2, 3, 4]);
    for (const t of e.scriptTimings!) if (t.kept !== undefined) expect(e.scripts![t.kept].duration).toBe(t.duration);
  });

  it("omits renderStart / styleAndLayoutStart when 0 or missing (a frame that did not render)", () => {
    const { win, deliver } = installObservers();
    browserCollector({ frames: false });
    deliver("long-animation-frame", { entryType: "long-animation-frame", startTime: 10, duration: 80, renderStart: 0, styleAndLayoutStart: 0, scripts: [s(12, 60)] } as unknown as Entry);
    deliver("long-animation-frame", { entryType: "long-animation-frame", startTime: 200, duration: 80 } as unknown as Entry);
    const [a, b] = win.__perf!.loaf;
    expect("renderStart" in a || "styleAndLayoutStart" in a).toBe(false);
    expect("renderStart" in b || "styleAndLayoutStart" in b || "scriptTimings" in b).toBe(false);
  });

  it("reads missing timing numbers as 0 and keeps the payload JSON-safe", () => {
    const { win, deliver } = installObservers();
    browserCollector({ frames: false });
    deliver("long-animation-frame", { entryType: "long-animation-frame", startTime: 10, duration: 80, scripts: [{ duration: 12 }] } as unknown as Entry);
    const t = win.__perf!.loaf[0].scriptTimings![0];
    expect(t).toEqual({ startTime: 0, executionStart: 0, duration: 12, pauseDuration: 0, forcedStyleAndLayoutDuration: 0, kept: 0 });
    expect(() => JSON.stringify(win.__perf!.drain!())).not.toThrow();
  });
});

describe("browserCollector INP attribution", () => {
  it("flattens longestScript into primitive fields and keeps the totals", () => {
    const { win } = installObservers();
    let onInp: ((m: unknown) => void) | undefined;
    const noop = () => {};
    win.webVitals = { onLCP: noop, onCLS: noop, onTTFB: noop, onFCP: noop, onINP: (cb) => { onInp = cb as (m: unknown) => void; } };
    browserCollector({ frames: false });
    onInp!({
      name: "INP", value: 312, rating: "poor",
      attribution: {
        interactionTarget: "button#slow", inputDelay: 2, processingDuration: 290, presentationDelay: 20,
        totalScriptDuration: 280, totalStyleAndLayoutDuration: 12, totalPaintDuration: 8, totalUnattributedDuration: 12,
        longestScript: {
          entry: { sourceURL: "http://x.test/slow-click.js", sourceFunctionName: "slowClickHandler", invoker: "BUTTON#slow.onclick", invokerType: "event-listener", duration: 285, window: {} },
          subpart: "processing-duration",
          intersectingDuration: 280,
        },
        longAnimationFrameEntries: [{}],
      },
    });
    const a = win.__perf!.drain!().vitals.INP.attribution!;
    expect(a).toMatchObject({
      totalScriptDuration: 280, totalStyleAndLayoutDuration: 12, totalPaintDuration: 8, totalUnattributedDuration: 12,
      longestScriptSource: "http://x.test/slow-click.js",
      longestScriptFunction: "slowClickHandler",
      longestScriptInvoker: "BUTTON#slow.onclick",
      longestScriptInvokerType: "event-listener",
      longestScriptDuration: 285,
      longestScriptIntersectingDuration: 280,
      longestScriptSubpart: "processing-duration",
    });
    expect("longestScript" in a).toBe(false);
    expect(Object.values(a).every((v) => ["string", "number", "boolean"].includes(typeof v))).toBe(true);
  });

  it("adds no longestScript* field when web-vitals reported none", () => {
    const { win } = installObservers();
    let onInp: ((m: unknown) => void) | undefined;
    const noop = () => {};
    win.webVitals = { onLCP: noop, onCLS: noop, onTTFB: noop, onFCP: noop, onINP: (cb) => { onInp = cb as (m: unknown) => void; } };
    browserCollector({ frames: false });
    onInp!({ name: "INP", value: 40, rating: "good", attribution: { inputDelay: 1, longestScript: undefined } });
    const a = win.__perf!.drain!().vitals.INP.attribution!;
    expect(Object.keys(a).some((k) => k.startsWith("longestScript"))).toBe(false);
  });
});

describe("browserCollector soft navigations", () => {
  type Cb = (m: unknown) => void;
  /** web-vitals stubs that keep each registration's callback and options */
  const stubWebVitals = (win: PerfWindow) => {
    const regs: Array<{ name: string; cb: Cb; opts?: { reportSoftNavs?: boolean } }> = [];
    const on = (name: string) => (cb: (m: never) => void, opts?: object) => void regs.push({ name, cb: cb as Cb, opts });
    win.webVitals = { onLCP: on("LCP"), onCLS: on("CLS"), onINP: on("INP"), onTTFB: on("TTFB"), onFCP: on("FCP") };
    const soft = (name: string) => regs.find((r) => r.name === name && r.opts?.reportSoftNavs)?.cb;
    const hard = (name: string) => regs.find((r) => r.name === name && !r.opts?.reportSoftNavs)?.cb;
    return { regs, soft, hard };
  };
  const softMetric = (name: string, value: number, navigationId: number, url: string, start: number) => ({
    name, value, rating: "good", navigationType: "soft-navigation", navigationId, navigationURL: url, navigationStartTime: start, attribution: { target: "main>h1", entry: {} },
  });

  it("keeps each soft navigation's metrics apart from the page's vitals", () => {
    const { win } = installObservers(undefined, ["soft-navigation", "largest-contentful-paint"]);
    const wv = stubWebVitals(win);
    browserCollector({ frames: false, softNavigations: true });
    wv.hard("LCP")!({ name: "LCP", value: 900, rating: "poor" });
    wv.soft("LCP")!({ name: "LCP", value: 900, rating: "poor", navigationType: "navigate", navigationId: 1 });
    wv.soft("FCP")!(softMetric("FCP", 47, 7, "http://x.test/a", 488.7));
    wv.soft("LCP")!(softMetric("LCP", 60, 7, "http://x.test/a", 488.7));
    wv.soft("LCP")!(softMetric("LCP", 75, 7, "http://x.test/a", 488.7));
    wv.soft("INP")!(softMetric("INP", 120, 9, "http://x.test/b", 1100.1));
    const d = win.__perf!.drain!();
    expect(Object.keys(d.vitals)).toEqual(["LCP"]);
    expect(d.vitals.LCP!.value).toBe(900);
    expect(d.softNavigations).toEqual([
      {
        navigationId: 7, url: "http://x.test/a", startTime: 488.7,
        vitals: {
          FCP: { name: "FCP", value: 47, rating: "good", attribution: { target: "main>h1" } },
          LCP: { name: "LCP", value: 75, rating: "good", attribution: { target: "main>h1" } },
        },
      },
      { navigationId: 9, url: "http://x.test/b", startTime: 1100.1, vitals: { INP: { name: "INP", value: 120, rating: "good", attribution: { target: "main>h1" } } } },
    ]);
    // vitals are last-write-wins per document: a later drain reports them again
    expect(win.__perf!.drain!().softNavigations).toHaveLength(2);
  });

  it("takes a soft navigation's FCP from its entry at flush, before web-vitals' callback ran, which then wins", () => {
    const { win, queue } = installObservers(undefined, ["soft-navigation"]);
    const wv = stubWebVitals(win);
    browserCollector({ frames: false, softNavigations: true });
    queue("soft-navigation", { entryType: "soft-navigation", name: "http://x.test/a", startTime: 488.7, duration: 47, navigationId: 7, presentationTime: 536, paintTime: 533.5 } as never);
    const first = win.__perf!.drain!().softNavigations!;
    expect(first).toEqual([{ navigationId: 7, url: "http://x.test/a", startTime: 488.7, vitals: { FCP: { name: "FCP", value: 536 - 488.7, rating: "good", attribution: {} } } }]);
    wv.soft("FCP")!(softMetric("FCP", 47.3, 7, "http://x.test/a", 488.7));
    expect(win.__perf!.drain!().softNavigations![0]!.vitals.FCP!.value).toBe(47.3);
  });

  it("registers no soft-navigation callbacks unless asked: they add event listeners to the page", () => {
    const { win } = installObservers(undefined, ["soft-navigation"]);
    const wv = stubWebVitals(win);
    browserCollector({ frames: false });
    expect(wv.regs.some((r) => r.opts?.reportSoftNavs)).toBe(false);
    expect(win.__perf!.drain!()).not.toHaveProperty("softNavigations");
  });

  it("registers no soft-navigation callbacks, and drains none, where the browser has no soft navigations", () => {
    const { win } = installObservers(undefined, ["largest-contentful-paint"]);
    const wv = stubWebVitals(win);
    browserCollector({ frames: false, softNavigations: true });
    expect(wv.regs.some((r) => r.opts?.reportSoftNavs)).toBe(false);
    expect(win.__perf!.drain!()).not.toHaveProperty("softNavigations");
  });

  it("keeps the latest 50 soft navigations", () => {
    const { win } = installObservers(undefined, ["soft-navigation"]);
    const wv = stubWebVitals(win);
    browserCollector({ frames: false, softNavigations: true });
    for (let i = 1; i <= 52; i++) wv.soft("FCP")!(softMetric("FCP", 10, i, `http://x.test/${i}`, i * 100));
    const navs = win.__perf!.drain!().softNavigations!;
    expect(navs).toHaveLength(50);
    expect(navs[0]!.navigationId).toBe(3);
  });
});

describe("browserCollector detach / attach", () => {
  it("a detached store keeps its records for the next drain instead of emitting them", () => {
    const sent: Payload[] = [];
    const { win, longTask } = installObservers((p) => sent.push(JSON.parse(p)));
    browserCollector({ frames: false });
    const store = win.__perf!;
    longTask(100, 200);
    expect(sent).toHaveLength(1);
    store.detach!();
    longTask(400, 70);
    // The binding function is still there (removeBinding cannot take it away),
    // but nothing went through it and nothing was moved out.
    expect(sent).toHaveLength(1);
    expect(store.longTasks).toEqual([{ start: 400, duration: 70 }]);
    store.attach!();
    longTask(600, 80);
    expect(sent).toHaveLength(2);
    expect(sent[1].longTasks).toEqual([
      { start: 400, duration: 70 },
      { start: 600, duration: 80 },
    ]);
  });

  it("detach stops the frame probe; startFrames restarts it", () => {
    const { win, rafCallbacks } = installGlobals();
    vi.stubGlobal("cancelAnimationFrame", () => {});
    browserCollector();
    const store = win.__perf!;
    rafCallbacks[0](16);
    store.detach!();
    // The callback already scheduled sees the probe stopped and records nothing.
    rafCallbacks[1](32);
    expect(store.frames).toEqual([16]);
    expect(rafCallbacks).toHaveLength(2);
    store.startFrames!();
    expect(rafCallbacks).toHaveLength(3);
    rafCallbacks[2](48);
    expect(store.frames).toEqual([16, 48]);
  });

  it("bounds the buffers nothing drains", () => {
    const { win, rafCallbacks } = installGlobals();
    browserCollector();
    for (let i = 0; i < 36_005; i++) rafCallbacks[i](i);
    expect(win.__perf!.frames).toHaveLength(36_000);
    expect(win.__perf!.frames[0]).toBe(5);
  });

  it("bounds an undrained long-task buffer to the latest 10000", () => {
    const { win, longTask } = installObservers();
    browserCollector({ frames: false });
    for (let i = 0; i < 10_003; i++) longTask(i * 100, 60);
    expect(win.__perf!.longTasks).toHaveLength(10_000);
    expect(win.__perf!.longTasks[0]).toEqual({ start: 300, duration: 60 });
  });

  it.each([
    ["long-animation-frame", "loaf", {}],
    ["measure", "measures", { name: "m", detail: { __lbSpan: true } }],
    ["event", "events", { name: "click", interactionId: 1, processingStart: 0, processingEnd: 0 }],
    ["layout-shift", "layoutShifts", { value: 0.01, hadRecentInput: false, sources: [] }],
  ] as const)("bounds an undrained %s buffer to the latest 10000", (type, key, extra) => {
    const { win, deliver } = installObservers();
    browserCollector({ frames: false });
    for (let i = 0; i < 10_003; i++) deliver(type, { entryType: type, startTime: i * 100, duration: 60, ...extra });
    const buffer = win.__perf![key] as Array<{ start: number }>;
    expect(buffer).toHaveLength(10_000);
    expect(buffer[0].start).toBe(300);
  });
});

describe("collectorInitScript", () => {
  it("caches one script per frames setting", () => {
    expect(collectorInitScript()).toBe(collectorInitScript({ frames: true }));
    expect(collectorInitScript({ frames: false })).toBe(collectorInitScript({ frames: false }));
    expect(collectorInitScript({ frames: false })).not.toBe(collectorInitScript());
  });

  it("passes frames: false into the page", () => {
    expect(collectorInitScript({ frames: false })).toMatch(/\)\(\{"frames":false\}\);\n$/);
    expect(collectorInitScript()).toMatch(/\)\(\);\n$/);
  });
});

describe("browserCollector layout shifts", () => {
  const el = (localName: string, id = "", classes: string[] = []) => ({
    nodeType: 1,
    localName,
    id,
    classList: classes,
  });
  const rect = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

  it("records value, hadRecentInput and per-source selector + rects", () => {
    const { win, deliver } = installObservers();
    browserCollector({ frames: false });
    deliver("layout-shift", {
      entryType: "layout-shift",
      startTime: 420,
      duration: 0,
      value: 0.31,
      hadRecentInput: false,
      sources: [
        { node: el("h1", "content", ["title", "big", "x"]), previousRect: rect(0, 0, 800, 37.4), currentRect: rect(0, 500, 800, 37.4) },
        { node: null, previousRect: rect(1, 2, 3, 4), currentRect: rect(5, 6, 7, 8) },
      ],
    });
    expect(win.__perf!.layoutShifts).toEqual([
      {
        start: 420,
        value: 0.31,
        hadRecentInput: false,
        sources: [
          { selector: "h1#content.title.big", prev: [0, 0, 800, 37.4], cur: [0, 500, 800, 37.4] },
          { selector: null, prev: [1, 2, 3, 4], cur: [5, 6, 7, 8] },
        ],
      },
    ]);
  });

  it("names a text node by its parent element", () => {
    const { win, deliver } = installObservers();
    browserCollector({ frames: false });
    deliver("layout-shift", {
      entryType: "layout-shift",
      startTime: 1,
      duration: 0,
      value: 0.1,
      hadRecentInput: true,
      sources: [{ node: { nodeType: 3, parentElement: el("p") }, previousRect: rect(0, 0, 1, 1), currentRect: rect(0, 9, 1, 1) }],
    });
    expect(win.__perf!.layoutShifts![0].sources[0].selector).toBe("p");
    expect(win.__perf!.layoutShifts![0].hadRecentInput).toBe(true);
  });

  it("drain() moves layout shifts out and reports layoutShiftSupported", () => {
    const { win, deliver } = installObservers(undefined, ["layout-shift", "longtask"]);
    browserCollector({ frames: false });
    deliver("layout-shift", { entryType: "layout-shift", startTime: 5, duration: 0, value: 0.2, hadRecentInput: false, sources: [] });
    const p = win.__perf!.drain!();
    expect(p.layoutShifts).toHaveLength(1);
    expect(p.layoutShiftSupported).toBe(true);
    expect(win.__perf!.drain!().layoutShifts).toEqual([]);
  });

  it("reports layoutShiftSupported false when the entry type is not supported", () => {
    const { win } = installObservers();
    browserCollector({ frames: false });
    expect(win.__perf!.drain!().layoutShiftSupported).toBe(false);
  });

  it("flush() pulls queued layout-shift records", () => {
    const { win, queue } = installObservers();
    browserCollector({ frames: false });
    queue("layout-shift", { entryType: "layout-shift", startTime: 7, duration: 0, value: 0.05, hadRecentInput: false, sources: [] });
    win.__perf!.flush!();
    expect(win.__perf!.layoutShifts!.map((s) => s.start)).toEqual([7]);
  });

  it("emits to node on a layout-shift callback, like the other observers", () => {
    const sent: Array<{ layoutShifts?: unknown[] }> = [];
    const { deliver } = installObservers((p) => sent.push(JSON.parse(p)), ["layout-shift"]);
    browserCollector({ frames: false });
    deliver("layout-shift", { entryType: "layout-shift", startTime: 9, duration: 0, value: 0.2, hadRecentInput: false, sources: [] });
    expect(sent.flatMap((p) => p.layoutShifts ?? [])).toHaveLength(1);
  });
});
