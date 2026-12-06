import { describe, expect, it } from "vitest";
import { buildSpanCpu, buildTraceRender, diffMetrics, type TraceEvent } from "./render";

describe("diffMetrics", () => {
  it("converts CDP second-counters to ms deltas", () => {
    const before = { RecalcStyleDuration: 0.01, LayoutDuration: 0.02, ScriptDuration: 0.1, RecalcStyleCount: 1, LayoutCount: 1, Nodes: 100 };
    const after = { RecalcStyleDuration: 0.015, LayoutDuration: 0.05, ScriptDuration: 0.3, RecalcStyleCount: 4, LayoutCount: 2, Nodes: 180 };
    const r = diffMetrics(before, after);
    expect(r.recalcStyleMs).toBe(5);
    expect(r.layoutMs).toBe(30);
    expect(r.scriptMs).toBe(200);
    expect(r.recalcStyleCount).toBe(3);
    expect(r.nodes).toBe(80);
  });

  it("reads a counter that started over (a navigation in Chromium 153) as what it counted since", () => {
    const before = { ScriptDuration: 0.5, LayoutCount: 9, Nodes: 300 };
    const after = { ScriptDuration: 0.002, LayoutCount: 2, Nodes: 120 };
    const r = diffMetrics(before, after);
    expect(r.scriptMs).toBe(2);
    expect(r.layoutCount).toBe(2);
    // Nodes fall when a page removes them; that stays a negative delta.
    expect(r.nodes).toBe(-180);
  });
});

describe("buildTraceRender", () => {
  it("sums Paint/GPUTask durations inside the window only", () => {
    const events: TraceEvent[] = [
      { name: "Paint", ph: "X", ts: 1500, dur: 2000 },
      { name: "GPUTask", ph: "X", ts: 1600, dur: 4000 },
      { name: "Paint", ph: "X", ts: 9000, dur: 1000 }, // outside
    ];
    const r = buildTraceRender(events, 1000, 2000);
    expect(r.paintCount).toBe(1);
    expect(r.paintMs).toBe(2);
    expect(r.gpuMs).toBe(4);
  });
});

describe("buildSpanCpu", () => {
  it("aggregates long tasks that start inside the window", () => {
    const cpu = buildSpanCpu(
      { startEpochMs: 1000, endEpochMs: 2000 },
      [
        { epochStart: 1100, duration: 60 },
        { epochStart: 1500, duration: 120 },
        { epochStart: 5000, duration: 999 }, // outside
      ],
      [{ epochStart: 1200, duration: 200, blocking: 150 }],
    );
    expect(cpu.longTaskCount).toBe(2);
    expect(cpu.blockingMs).toBe(180);
    expect(cpu.maxLongTaskMs).toBe(120);
    expect(cpu.maxLoafBlockingMs).toBe(150);
  });

  const sc = (
    sourceURL: string,
    fn: string,
    duration: number,
    forced: number,
    invoker = "BUTTON.onclick",
    invokerType = "event-listener",
  ) => ({
    sourceURL,
    sourceFunctionName: fn,
    invoker,
    invokerType,
    duration,
    forcedStyleAndLayoutDuration: forced,
  });
  const win = { startEpochMs: 1000, endEpochMs: 2000 };

  it("leaves forcedLayoutMs and loafScripts absent when no in-span LoAF had scripts", () => {
    const cpu = buildSpanCpu(
      win,
      [],
      [
        { epochStart: 1200, duration: 200, blocking: 150 },
        { epochStart: 5000, duration: 90, blocking: 40, scripts: [sc("http://x/a.js", "f", 80, 70)] }, // outside
      ],
    );
    expect(cpu).toEqual({
      longTaskCount: 0,
      blockingMs: 0,
      maxLongTaskMs: 0,
      loafCount: 1,
      maxLoafBlockingMs: 150,
    });
  });

  it("groups in-span scripts by source + function, sums them, and takes the invoker of the longest", () => {
    const cpu = buildSpanCpu(
      win,
      [],
      [
        {
          epochStart: 1100,
          duration: 200,
          blocking: 150,
          forcedLayout: 90.04, // frame total, above the kept scripts' sum
          scripts: [
            sc("http://x/react-dom.js", "dispatch", 120.04, 80.02, "DIV#root.onclick"),
            sc("http://x/app.js", "", 10, 0, "http://x/app.js", "classic-script"),
          ],
        },
        {
          // no forcedLayout (older payload): falls back to the kept scripts' sum
          epochStart: 1500,
          duration: 100,
          blocking: 50,
          scripts: [sc("http://x/react-dom.js", "dispatch", 60, 30, "DIV#root.onkeydown")],
        },
        // an in-span frame without scripts counts as LoAF, adds nothing here
        { epochStart: 1700, duration: 320, blocking: 300 },
      ],
    );
    expect(cpu.loafCount).toBe(3);
    expect(cpu.maxLoafBlockingMs).toBe(300);
    expect(cpu.forcedLayoutMs).toBe(120); // 90 + 30
    expect(cpu.loafScripts).toEqual([
      {
        source: "http://x/react-dom.js",
        function: "dispatch",
        invoker: "DIV#root.onclick",
        invokerType: "event-listener",
        durationMs: 180,
        forcedLayoutMs: 110,
        count: 2,
      },
      {
        source: "http://x/app.js",
        function: "",
        invoker: "http://x/app.js",
        invokerType: "classic-script",
        durationMs: 10,
        forcedLayoutMs: 0,
        count: 1,
      },
    ]);
  });

  it("keeps the top 5 groups, longest first, ties by source then function", () => {
    const scripts = ["f", "e", "d", "c", "b", "a"].map((n) => sc(`http://x/${n}.js`, n, 10, 1));
    const cpu = buildSpanCpu(
      win,
      [],
      [{ epochStart: 1100, duration: 100, blocking: 50, forcedLayout: 9, scripts }],
    );
    expect(cpu.loafScripts!.map((l) => l.source)).toEqual([
      "http://x/a.js",
      "http://x/b.js",
      "http://x/c.js",
      "http://x/d.js",
      "http://x/e.js",
    ]);
    expect(cpu.forcedLayoutMs).toBe(9); // the frame total, not the top groups' sum
  });

  it("reports forcedLayoutMs 0 when the scripts forced no layout", () => {
    const cpu = buildSpanCpu(
      win,
      [],
      [{ epochStart: 1100, duration: 100, blocking: 50, forcedLayout: 0, scripts: [sc("http://x/a.js", "f", 60, 0)] }],
    );
    expect(cpu.forcedLayoutMs).toBe(0);
    expect(cpu.loafScripts).toHaveLength(1);
  });
});
