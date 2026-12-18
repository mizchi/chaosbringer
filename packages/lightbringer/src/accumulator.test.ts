import { describe, expect, it, vi } from "vitest";
import { PerfAccumulator, accumulateSnapshot } from "./accumulator";
import type { DrainPayload } from "./browser";
import { buildReport, buildSpanReport, firstPartyDomainOf, logSummary } from "./report";
import type { RawSpan } from "./controller";

const payload = (over: Partial<DrainPayload> = {}): DrainPayload => ({
  timeOrigin: 1_000_000,
  url: "http://x.test/a",
  vitals: {},
  longTasks: [],
  loaf: [],
  measures: [],
  events: [],
  frames: [],
  ...over,
});

const vital = (name: string, value: number) => ({ name, value, rating: "good", attribution: {} });

const span = (name: string, start: number, end: number): RawSpan => ({
  name,
  startEpochMs: start,
  endEpochMs: end,
  capped: false,
  render: {
    recalcStyleCount: 0,
    recalcStyleMs: 0,
    layoutCount: 0,
    layoutMs: 0,
    nodes: 0,
    scriptMs: 0,
  },
  memory: {
    jsHeapUsedMB: 0,
    jsHeapDeltaMB: 0,
    arrayBuffers: 0,
    domNodes: 0,
    jsEventListeners: 0,
    listenersDelta: 0,
    documentsDelta: 0,
  },
  traceStartUs: 0,
  traceEndUs: 0,
});

describe("PerfAccumulator", () => {
  it("carries a LoAF's scripts and forcedLayout to its epoch entry, and leaves them absent when there were none", () => {
    const acc = new PerfAccumulator();
    const scripts = [
      { sourceURL: "http://x.test/a.js", sourceFunctionName: "run", invoker: "BUTTON.onclick", invokerType: "event-listener", duration: 90, forcedStyleAndLayoutDuration: 60 },
    ];
    acc.add(
      payload({
        loaf: [
          { start: 11, duration: 130, blocking: 70, scripts, forcedLayout: 0 },
          { start: 300, duration: 60, blocking: 10 },
        ],
      }),
    );
    expect(acc.loaf[0]).toEqual({ epochStart: 1_000_011, duration: 130, blocking: 70, scripts, forcedLayout: 0 });
    expect("scripts" in acc.loaf[1] || "forcedLayout" in acc.loaf[1]).toBe(false);
  });

  it("shifts every entry to epoch ms with its own document's timeOrigin", () => {
    const acc = new PerfAccumulator();
    acc.add(
      payload({
        longTasks: [{ start: 10, duration: 120 }],
        loaf: [{ start: 11, duration: 130, blocking: 70 }],
        measures: [{ name: "m", start: 5, duration: 2, detail: { __lbSpan: true } }],
        events: [{ start: 20, duration: 40, type: "click", processingStart: 25, processingEnd: 30 }],
        frames: [1, 17],
      }),
    );
    acc.add(payload({ timeOrigin: 2_000_000, url: "http://x.test/b", longTasks: [{ start: 3, duration: 60 }] }));
    expect(acc.longTasks).toEqual([
      { epochStart: 1_000_010, duration: 120 },
      { epochStart: 2_000_003, duration: 60 },
    ]);
    expect(acc.loaf).toEqual([{ epochStart: 1_000_011, duration: 130, blocking: 70 }]);
    expect(acc.measures[0].startTime).toBe(1_000_005);
    expect(acc.events[0]).toMatchObject({ epochStart: 1_000_020, start: 20, processingStart: 25 });
    expect(acc.frames).toEqual([1_000_001, 1_000_017]);
    expect(acc.documents.map((d) => d.url)).toEqual(["http://x.test/a", "http://x.test/b"]);
  });

  it("ignores the initial about:blank document when it holds only frames", () => {
    const acc = new PerfAccumulator();
    acc.add(payload({ timeOrigin: 900_000, url: "about:blank", frames: [1, 17] }));
    expect(acc.sawDocument).toBe(false);
    expect(acc.frames).toEqual([]);
    acc.add(payload({ timeOrigin: 900_000, url: "about:blank", longTasks: [{ start: 1, duration: 60 }] }));
    expect(acc.documents.map((d) => d.url)).toEqual(["about:blank"]);
  });

  it("flags a document whose performance.now was patched before the collector", () => {
    const acc = new PerfAccumulator();
    acc.add(payload());
    expect(acc.clockPatched).toBe(false);
    acc.add(payload({ clockPatched: true }));
    expect(acc.clockPatched).toBe(true);
  });

  it("keeps vitals per document, last-write-wins per metric", () => {
    const acc = new PerfAccumulator();
    acc.add(payload({ vitals: { LCP: vital("LCP", 100), CLS: vital("CLS", 0) } }));
    acc.add(payload({ vitals: { LCP: vital("LCP", 250) } }));
    expect(acc.documents).toHaveLength(1);
    expect(acc.documents[0].vitals.LCP.value).toBe(250);
    expect(acc.documents[0].vitals.CLS.value).toBe(0);
  });

  it("orders documents by timeOrigin even when a pagehide emit arrives late", () => {
    const acc = new PerfAccumulator();
    acc.add(payload({ timeOrigin: 3000, url: "c" }));
    acc.add(payload({ timeOrigin: 1000, url: "a" }));
    acc.add(payload({ timeOrigin: 2000, url: "b" }));
    expect(acc.documents.map((d) => d.url)).toEqual(["a", "b", "c"]);
    expect(acc.lastDocument()?.url).toBe("c");
  });

  it("filters frames by the retention policy and trims the idle tail", () => {
    let from = Infinity;
    const acc = new PerfAccumulator({ keepFramesFrom: () => from });
    acc.add(payload({ timeOrigin: 0, frames: [1, 2, 3] }));
    expect(acc.frames).toEqual([]);
    from = 2;
    acc.add(payload({ timeOrigin: 0, frames: [1, 2, 3, 4] }));
    expect(acc.frames).toEqual([2, 3, 4]);
    acc.dropFramesAfter(3);
    expect(acc.frames).toEqual([2, 3]);
  });

  it("drops every payload of an ignored document", () => {
    const acc = new PerfAccumulator();
    acc.ignoreDocument(1_000_000);
    acc.add(payload({ longTasks: [{ start: 1, duration: 60 }], vitals: { TTFB: vital("TTFB", 9) } }));
    acc.add(payload({ timeOrigin: 2_000_000, url: "http://x.test/b" }));
    expect(acc.longTasks).toEqual([]);
    expect(acc.documents.map((d) => d.url)).toEqual(["http://x.test/b"]);
  });

  it("ignores empty / malformed payloads and tracks sawDocument", () => {
    const acc = new PerfAccumulator();
    acc.add(null);
    acc.add(undefined);
    acc.add({} as DrainPayload);
    expect(acc.sawDocument).toBe(false);
    acc.add({ timeOrigin: 5, url: "u" } as DrainPayload);
    expect(acc.sawDocument).toBe(true);
  });

  it("shifts layout shifts to epoch ms and keeps their sources", () => {
    const acc = new PerfAccumulator();
    const sources = [
      {
        selector: "h1#content",
        prev: [0, 0, 10, 10] as [number, number, number, number],
        cur: [0, 500, 10, 10] as [number, number, number, number],
      },
    ];
    acc.add(payload({ layoutShifts: [{ start: 420, value: 0.3, hadRecentInput: false, sources }] }));
    expect(acc.layoutShifts).toEqual([{ epochStart: 1_000_420, value: 0.3, hadRecentInput: false, sources }]);
  });

  it("marks layout shifts supported once any document reported support", () => {
    const acc = new PerfAccumulator();
    acc.add(payload({ layoutShiftSupported: false }));
    expect(acc.layoutShiftSupported).toBe(false);
    acc.add(payload({ timeOrigin: 2_000_000, layoutShiftSupported: true }));
    acc.add(payload({ timeOrigin: 3_000_000 }));
    expect(acc.layoutShiftSupported).toBe(true);
  });

  it("keeps an about:blank document that holds a layout shift", () => {
    const acc = new PerfAccumulator();
    acc.add(payload({ url: "about:blank", layoutShifts: [{ start: 1, value: 0.1, hadRecentInput: false, sources: [] }] }));
    expect(acc.sawDocument).toBe(true);
  });

  it("ignores an empty about:blank payload's layout-shift support", () => {
    const acc = new PerfAccumulator();
    acc.add(payload({ url: "about:blank", layoutShiftSupported: true }));
    expect(acc.layoutShiftSupported).toBe(false);
  });

  it("accumulateSnapshot never claims layout-shift support", () => {
    const acc = accumulateSnapshot({ vitals: {}, longTasks: [], loaf: [], measures: [] }, 1_000_000);
    expect(acc.layoutShiftSupported).toBe(false);
  });
  it("shifts a LoAF's render / style-and-layout start and every script timing to epoch ms", () => {
    const acc = new PerfAccumulator();
    acc.add(
      payload({
        loaf: [
          {
            start: 11, duration: 130, blocking: 70, renderStart: 120, styleAndLayoutStart: 125,
            scriptTimings: [
              { startTime: 12, executionStart: 13, duration: 90, pauseDuration: 4, forcedStyleAndLayoutDuration: 20, kept: 0 },
              { startTime: 105, executionStart: 0, duration: 6, pauseDuration: 0, forcedStyleAndLayoutDuration: 0 },
            ],
          },
        ],
      }),
    );
    expect(acc.loaf[0]).toMatchObject({ epochStart: 1_000_011, epochRenderStart: 1_000_120, epochStyleAndLayoutStart: 1_000_125 });
    expect(acc.loaf[0].scriptTimings).toEqual([
      { epochStart: 1_000_012, epochExecutionStart: 1_000_013, duration: 90, pauseDuration: 4, forcedStyleAndLayoutDuration: 20, kept: 0 },
      { epochStart: 1_000_105, duration: 6, pauseDuration: 0, forcedStyleAndLayoutDuration: 0 },
    ]);
  });
});

describe("buildReport from accumulated entries", () => {
  it("attributes a pre-navigation long task to its span and lists documents", () => {
    const acc = new PerfAccumulator();
    acc.add(
      payload({
        timeOrigin: 1_000_000,
        vitals: { TTFB: vital("TTFB", 5) },
        longTasks: [{ start: 100, duration: 120 }],
      }),
    );
    acc.add(payload({ timeOrigin: 1_000_500, url: "http://x.test/b", vitals: { TTFB: vital("TTFB", 9) } }));
    const r = buildReport("t", "http://x.test/b", acc, [span("a", 1_000_050, 1_000_300), span("b", 1_000_600, 1_000_700)], []);
    expect(r.spans[0].cpu).toMatchObject({ longTaskCount: 1, blockingMs: 120 });
    expect(r.spans[1].cpu.longTaskCount).toBe(0);
    expect(r.vitals.TTFB.value).toBe(9);
    expect(r.documents?.map((d) => d.url)).toEqual(["http://x.test/a", "http://x.test/b"]);
  });

  it("counts the documents a span navigated to, from their timeOrigin, whatever memory reads", () => {
    // Under memGc the forced GC collects the old document before the end
    // reading, so `memory.documentsDelta` reads 0 on a navigation. The new
    // document's timeOrigin still falls inside the span.
    const acc = new PerfAccumulator();
    acc.add(payload({ timeOrigin: 1_000_000 }));
    acc.add(payload({ timeOrigin: 1_000_500, url: "http://x.test/b" }));
    acc.add(payload({ timeOrigin: 1_000_900, url: "http://x.test/c" }));
    const r = buildReport(
      "t",
      "http://x.test/c",
      acc,
      [span("load", 999_990, 1_000_100), span("stay", 1_000_200, 1_000_400), span("nav2", 1_000_450, 1_001_000)],
      [],
    );
    expect(r.spans.map((s) => s.memory.documentsDelta)).toEqual([0, 0, 0]);
    expect(r.spans[0].navigations).toBe(1);
    // absent, not 0, on a span that stayed on its document
    expect(r.spans[1]).not.toHaveProperty("navigations");
    expect(r.spans[2].navigations).toBe(2);
  });

  it("omits documents for a single document and matches the legacy snapshot form", () => {
    const raw = {
      vitals: { LCP: vital("LCP", 42) },
      longTasks: [{ start: 100, duration: 80 }],
      loaf: [],
      measures: [
        { name: "outer", start: 10, duration: 100, detail: { __lbSpan: true, attributes: { k: 1 } } },
        { name: "inner", start: 20, duration: 10, detail: { __lbSpan: true, attributes: {} } },
      ],
      events: [],
      frames: [],
    };
    const spans = [span("s", 1_000_000, 1_000_300)];
    const legacy = buildReport("t", "http://x.test/", raw, 1_000_000, spans, []);
    const viaAcc = buildReport("t", "http://x.test/", accumulateSnapshot(raw, 1_000_000), spans, []);
    expect(viaAcc).toEqual(legacy);
    expect(legacy.documents).toBeUndefined();
    expect(legacy.appSpans.map((s) => [s.name, s.startUnixMs, s.parentSpanId])).toEqual([
      ["outer", 1_000_010, undefined],
      ["inner", 1_000_020, "s0"],
    ]);
    expect(legacy.appSpans[0].attributes).toEqual({ k: 1 });
    expect(legacy.spans[0].cpu.blockingMs).toBe(80);
  });
});

describe("buildSpanReport", () => {
  it("is what buildReport reports for the same span, so a mid-run peek agrees with the report", () => {
    const acc = new PerfAccumulator();
    acc.add(
      payload({
        longTasks: [{ start: 100, duration: 120 }],
        events: [{ start: 110, duration: 90, type: "click", processingStart: 115, processingEnd: 190 }],
      }),
    );
    const reqs = [
      { url: "http://x.test/api", type: "Fetch", startMono: 0, startEpochMs: 1_000_120, endEpochMs: 1_000_180, encoded: 2048 },
    ];
    const spans = [span("a", 1_000_050, 1_000_300)];
    const report = buildReport("t", "http://x.test/a", acc, spans, reqs);
    const peek = buildSpanReport(spans[0], acc, reqs, firstPartyDomainOf("http://x.test/a"));
    expect(peek).toEqual(report.spans[0]);
    expect(peek.cpu.blockingMs).toBe(120);
    expect(peek.network.requestCount).toBe(1);
    expect(peek.interaction?.maxDurationMs).toBe(90);
  });

  it("reports layoutShift on every span when supported, zero-filled when none fell in it", () => {
    const acc = new PerfAccumulator();
    acc.add(
      payload({
        layoutShiftSupported: true,
        layoutShifts: [{ start: 100, value: 0.3, hadRecentInput: false, sources: [{ selector: "h1#content", prev: [0, 0, 1, 1], cur: [0, 9, 1, 1] }] }],
      }),
    );
    const fp = firstPartyDomainOf("http://x.test/a");
    const hit = buildSpanReport(span("a", 1_000_050, 1_000_300), acc, [], fp);
    const quiet = buildSpanReport(span("b", 1_000_400, 1_000_500), acc, [], fp);
    expect(hit.layoutShift).toMatchObject({ score: 0.3, count: 1, sources: [{ selector: "h1#content" }] });
    expect(quiet.layoutShift).toEqual({ score: 0, count: 0, inputExcludedCount: 0, maxValue: 0, sources: [] });
  });

  it("omits layoutShift when unsupported, and on the legacy snapshot path", () => {
    const acc = new PerfAccumulator();
    acc.add(payload({ layoutShifts: [{ start: 100, value: 0.3, hadRecentInput: false, sources: [] }] }));
    expect(buildSpanReport(span("a", 1_000_050, 1_000_300), acc, [], "")).not.toHaveProperty("layoutShift");
    const legacy = buildReport("t", "http://x.test/a", { vitals: {}, longTasks: [], loaf: [], measures: [] } as never, 1_000_000, [span("a", 1_000_050, 1_000_300)], []);
    expect(legacy.spans[0]).not.toHaveProperty("layoutShift");
  });
});

describe("LoAF scripts in the report", () => {
  const scripts = [
    {
      sourceURL: "http://x.test/node_modules/.vite/deps/react-dom_client.js?v=1",
      sourceFunctionName: "dispatchDiscreteEvent",
      invoker: "DIV#root.onclick",
      invokerType: "event-listener",
      duration: 240.04,
      forcedStyleAndLayoutDuration: 180.02,
    },
  ];
  const reportWith = (loaf: DrainPayload["loaf"]) => {
    const acc = new PerfAccumulator();
    acc.add(payload({ loaf }));
    return buildReport("t", "http://x.test/a", acc, [span("click", 1_000_000, 1_001_000)], []);
  };
  const printed = (r: ReturnType<typeof buildReport>) => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      logSummary(r);
      return spy.mock.calls.map((c) => String(c[0])).join("\n");
    } finally {
      spy.mockRestore();
    }
  };

  it("reports the span's LoAF scripts and forced layout", () => {
    const cpu = reportWith([
      { start: 100, duration: 260, blocking: 210, forcedLayout: 200.01, scripts },
    ]).spans[0].cpu;
    expect(cpu.forcedLayoutMs).toBe(200); // the frame total, above the kept script's 180
    expect(cpu.loafScripts).toEqual([
      {
        source: scripts[0].sourceURL,
        function: "dispatchDiscreteEvent",
        invoker: "DIV#root.onclick",
        invokerType: "event-listener",
        durationMs: 240,
        forcedLayoutMs: 180,
        count: 1,
      },
    ]);
  });

  it("prints a ↳ loaf line under cpu naming the script, its time and its forced layout", () => {
    const out = printed(
      reportWith([{ start: 100, duration: 260, blocking: 210, forcedLayout: 200, scripts }]),
    );
    expect(out).toContain("↳ loaf");
    expect(out).toContain(
      "event-listener /node_modules/.vite/deps/react-dom_client.js?v=1:dispatchDiscreteEvent 240ms (layout 180ms)",
    );
    expect(out.indexOf("↳ loaf")).toBeGreaterThan(out.indexOf("longtasks="));
    // the span total covers every script of the frame, not only the kept ones
    expect(out).toMatch(/↳ loaf .*forced=200ms/);
  });

  it("prints no ↳ loaf line, and no new cpu fields, without LoAF scripts", () => {
    const r = reportWith([{ start: 100, duration: 260, blocking: 210 }]);
    expect("loafScripts" in r.spans[0].cpu).toBe(false);
    expect("forcedLayoutMs" in r.spans[0].cpu).toBe(false);
    expect(printed(r)).not.toContain("↳ loaf");
  });
});

describe("buildReport interaction attribution", () => {
  const ev = { start: 100, duration: 200, type: "click", processingStart: 110, processingEnd: 290 };
  const timedLoaf = {
    start: 105, duration: 190, blocking: 140, styleAndLayoutStart: 280, renderStart: 275,
    scripts: [{ sourceURL: "http://x.test/slow-click.js", sourceFunctionName: "slowClickHandler", invoker: "BUTTON#slow.onclick", invokerType: "event-listener", duration: 170, forcedStyleAndLayoutDuration: 0 }],
    scriptTimings: [{ startTime: 110, executionStart: 111, duration: 170, pauseDuration: 0, forcedStyleAndLayoutDuration: 0, kept: 0 }],
    forcedLayout: 0,
  };
  const build = (loaf: DrainPayload["loaf"], events = [ev]) => {
    const acc = new PerfAccumulator();
    acc.add(payload({ loaf, events }));
    return buildReport("t", "http://x.test/a", acc, [span("click", 1_000_000, 1_001_000)], []);
  };

  it("names the slow handler and splits the interaction", () => {
    const it = build([timedLoaf]).spans[0].interaction!;
    expect(it.scripts![0]).toMatchObject({ source: "http://x.test/slow-click.js", function: "slowClickHandler", subpart: "processing-duration" });
    expect(it.breakdown!.scriptMs).toBe(170);
  });

  it("serializes exactly as before with no LoAF (a browser without LoAF)", () => {
    const r = build([]);
    expect(JSON.stringify(r.spans[0].interaction)).toBe(
      JSON.stringify({ count: 1, maxDurationMs: 200, type: "click", inputDelayMs: 10, processingMs: 180, presentationMs: 10 }),
    );
  });

  it("a span with no interaction is unchanged: no interaction, cpu keys as before", () => {
    const r = build([timedLoaf], []);
    expect(r.spans[0].interaction).toBeUndefined();
    expect(Object.keys(r.spans[0].cpu).sort()).toEqual(
      ["blockingMs", "forcedLayoutMs", "loafCount", "loafScripts", "longTaskCount", "maxLoafBlockingMs", "maxLongTaskMs"],
    );
    expect(JSON.stringify(r.spans[0].cpu)).not.toMatch(/scriptTimings|epochStyleAndLayoutStart|renderStart/);
  });
});

describe("soft navigations", () => {
  const soft = (navigationId: number, url: string, startTime: number, vitals: Record<string, ReturnType<typeof vital>>) => ({
    navigationId,
    url,
    startTime,
    vitals,
  });
  const printed = (r: ReturnType<typeof buildReport>) => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      logSummary(r);
      return spy.mock.calls.map((c) => String(c[0])).join("\n");
    } finally {
      spy.mockRestore();
    }
  };

  it("merges each soft navigation's metrics across drains, last write wins, in start order", () => {
    const acc = new PerfAccumulator();
    acc.add(payload({ softNavigations: [soft(9, "http://x.test/b", 1100, { FCP: vital("FCP", 40) })] }));
    acc.add(payload({ softNavigations: [soft(7, "http://x.test/a", 500, { LCP: vital("LCP", 60) }), soft(9, "http://x.test/b", 1100, { FCP: vital("FCP", 45), INP: vital("INP", 80) })] }));
    expect(acc.documents[0].softNavigations?.map((s) => [s.url, Object.keys(s.vitals).sort(), s.vitals.FCP?.value])).toEqual([
      ["http://x.test/a", ["LCP"], undefined],
      ["http://x.test/b", ["FCP", "INP"], 45],
    ]);
  });

  it("reports them per route in navigation order, and nothing without any", () => {
    const acc = new PerfAccumulator();
    acc.add(payload({ timeOrigin: 1_000_000, url: "http://x.test/", softNavigations: [soft(7, "http://x.test/a", 488.7, { FCP: vital("FCP", 47.3), LCP: vital("LCP", 75) })] }));
    acc.add(payload({ timeOrigin: 2_000_000, url: "http://x.test/next", softNavigations: [soft(3, "http://x.test/next/b", 120, { INP: vital("INP", 120) })] }));
    const r = buildReport("t", "http://x.test/", acc, [span("s", 1_000_000, 1_001_000)], []);
    expect(r.softNavigations).toEqual([
      { url: "http://x.test/a", startMs: 488.7, vitals: { FCP: { value: 47.3, rating: "good", attribution: {} }, LCP: { value: 75, rating: "good", attribution: {} } } },
      { url: "http://x.test/next/b", startMs: 120, vitals: { INP: { value: 120, rating: "good", attribution: {} } } },
    ]);
    const none = new PerfAccumulator();
    none.add(payload());
    expect(buildReport("t", "http://x.test/", none, [span("s", 1_000_000, 1_001_000)], [])).not.toHaveProperty("softNavigations");
  });

  it("prints a line per soft navigation", () => {
    const acc = new PerfAccumulator();
    acc.add(payload({ softNavigations: [soft(7, "http://x.test/a", 488.7, { FCP: vital("FCP", 47.3), LCP: vital("LCP", 75), CLS: vital("CLS", 0) })] }));
    const out = printed(buildReport("t", "http://x.test/", acc, [span("s", 1_000_000, 1_001_000)], []));
    expect(out).toContain("  soft navigations (per route, from the interaction that started each)");
    expect(out).toContain("    /a  at 488.7ms  FCP=47.3 (good)  LCP=75 (good)  INP=n/a  CLS=0 (good)");
  });
});
