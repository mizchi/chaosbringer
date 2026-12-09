import { describe, expect, it } from "vitest";
import { buildSpanFrames, buildSpanInteraction, pickAttribution } from "./vitals";

describe("pickAttribution", () => {
  it("keeps the LCP element under web-vitals 5+'s name, target", () => {
    expect(pickAttribution("LCP", { target: "img#hero", url: "http://x.test/hero.jpg" })).toEqual({ target: "img#hero", url: "http://x.test/hero.jpg" });
  });
  it("keeps INP's longestScript* fields and totals", () => {
    const attr = {
      inputDelay: 2, processingDuration: 290, presentationDelay: 20,
      totalScriptDuration: 280, totalStyleAndLayoutDuration: 12, totalPaintDuration: 8, totalUnattributedDuration: 12,
      longestScriptSource: "http://x.test/a.js", longestScriptFunction: "f", longestScriptInvoker: "BUTTON.onclick",
      longestScriptInvokerType: "event-listener", longestScriptDuration: 285, longestScriptIntersectingDuration: 280,
      longestScriptSubpart: "processing-duration", interactionTime: 1234,
    };
    const { interactionTime: _dropped, ...kept } = attr;
    expect(pickAttribution("INP", attr)).toEqual(kept);
  });
  it("keeps only the LCP sub-parts", () => {
    const out = pickAttribution("LCP", {
      timeToFirstByte: 100,
      elementRenderDelay: 20,
      unrelated: 1,
    });
    expect(out).toEqual({ timeToFirstByte: 100, elementRenderDelay: 20 });
  });
  it("returns empty for an unknown metric", () => {
    expect(pickAttribution("FCP", { x: 1 })).toEqual({});
  });
});

describe("buildSpanInteraction", () => {
  const span = { startEpochMs: 1000, endEpochMs: 2000 };
  it("splits the worst interaction into input / processing / presentation", () => {
    const it1 = buildSpanInteraction(span, [
      { epochStart: 1100, duration: 80, type: "click", start: 100, processingStart: 110, processingEnd: 150 },
    ]);
    expect(it1?.type).toBe("click");
    expect(it1?.inputDelayMs).toBe(10);
    expect(it1?.processingMs).toBe(40);
    expect(it1?.presentationMs).toBe(30);
  });
  it("adds scripts and breakdown from the LoAFs overlapping the worst interaction; phases unchanged", () => {
    const ev = { epochStart: 1100, duration: 80, type: "click", start: 100, processingStart: 110, processingEnd: 150 };
    const loaf = [{
      epochStart: 1105, duration: 60, epochStyleAndLayoutStart: 1160,
      scripts: [{ sourceURL: "http://x.test/a.js", sourceFunctionName: "onClick", invoker: "BUTTON.onclick", invokerType: "event-listener", duration: 40, forcedStyleAndLayoutDuration: 0 }],
      scriptTimings: [{ epochStart: 1110, duration: 40, pauseDuration: 0, forcedStyleAndLayoutDuration: 0, kept: 0 }],
    }];
    const out = buildSpanInteraction(span, [ev], loaf)!;
    expect(out).toMatchObject({ count: 1, maxDurationMs: 80, inputDelayMs: 10, processingMs: 40, presentationMs: 30 });
    expect(out.scripts![0]).toMatchObject({ function: "onClick", intersectingMs: 40, subpart: "processing-duration" });
    // script 40; layout 1165-1160 = 5; paint 1180-1165 = 15; rest 20
    expect(out.breakdown).toEqual({ scriptMs: 40, styleAndLayoutMs: 5, paintMs: 15, unattributedMs: 20 });
  });
  it("widens the join's processing bounds over the worst entry's render-time group; phases stay the worst entry's", () => {
    // Playwright click: pointerup (stored first, ~0 processing) ties click on duration.
    const up = { epochStart: 1100, duration: 80, type: "pointerup", start: 100, processingStart: 101, processingEnd: 101.5 };
    const click = { epochStart: 1100, duration: 80, type: "click", start: 100, processingStart: 102, processingEnd: 150 };
    const loaf = [{
      epochStart: 1101, duration: 60, epochStyleAndLayoutStart: 1155,
      scripts: [{ sourceURL: "http://x.test/a.js", sourceFunctionName: "onClick", invoker: "BUTTON.onclick", invokerType: "event-listener", duration: 45, forcedStyleAndLayoutDuration: 0 }],
      scriptTimings: [{ epochStart: 1103, duration: 45, pauseDuration: 0, forcedStyleAndLayoutDuration: 0, kept: 0 }],
    }];
    const out = buildSpanInteraction(span, [up, click], loaf)!;
    expect(out).toMatchObject({ type: "pointerup", inputDelayMs: 1, processingMs: 0.5 });
    expect(out.scripts![0]).toMatchObject({ function: "onClick", subpart: "processing-duration" });
  });
  it("an entry presented more than 8 ms away does not widen the bounds", () => {
    const worst = { epochStart: 1100, duration: 80, type: "pointerup", start: 100, processingStart: 101, processingEnd: 101.5 };
    const far = { epochStart: 1150, duration: 48, type: "keydown", start: 150, processingStart: 151, processingEnd: 190 };
    const loaf = [{
      epochStart: 1101, duration: 60,
      scripts: [{ sourceURL: "http://x.test/a.js", sourceFunctionName: "late", invoker: "x", invokerType: "user-callback", duration: 20, forcedStyleAndLayoutDuration: 0 }],
      scriptTimings: [{ epochStart: 1120, duration: 20, pauseDuration: 0, forcedStyleAndLayoutDuration: 0, kept: 0 }],
    }];
    const out = buildSpanInteraction(span, [worst, far], loaf)!;
    expect(out.scripts![0].subpart).toBe("presentation-delay");
  });
  it("keeps the old shape exactly when no LoAF overlaps", () => {
    const ev = { epochStart: 1100, duration: 80, type: "click", start: 100, processingStart: 110, processingEnd: 150 };
    const out = buildSpanInteraction(span, [ev], [{ epochStart: 1500, duration: 60 }])!;
    expect(Object.keys(out)).toEqual(["count", "maxDurationMs", "type", "inputDelayMs", "processingMs", "presentationMs"]);
  });
  it("returns undefined when no interaction falls in the window", () => {
    expect(buildSpanInteraction(span, [])).toBeUndefined();
  });
});

describe("buildSpanFrames", () => {
  it("counts dropped frames from gaps larger than one refresh", () => {
    // 1000, 1016.7 (ok), then a 50ms hitch to 1066.7 (≈2 missed frames)
    const f = buildSpanFrames({ startEpochMs: 1000, endEpochMs: 2000 }, [1000, 1016.7, 1066.7]);
    expect(f?.droppedFrames).toBe(2);
    expect(f?.longestFrameMs).toBe(50);
  });
  it("returns undefined with fewer than two frames", () => {
    expect(buildSpanFrames({ startEpochMs: 1000, endEpochMs: 2000 }, [1000])).toBeUndefined();
  });
});
