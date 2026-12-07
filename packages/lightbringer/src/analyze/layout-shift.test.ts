import { describe, expect, it } from "vitest";
import { buildSpanLayoutShift, type EpochLayoutShift } from "./layout-shift";

const span = { startEpochMs: 1000, endEpochMs: 2000 };
const shift = (
  epochStart: number,
  value: number,
  sources: Array<[string | null, number?]> = [],
  hadRecentInput = false,
): EpochLayoutShift => ({
  epochStart,
  value,
  hadRecentInput,
  sources: sources.map(([selector, y = 0]) => ({ selector, prev: [0, y, 10, 10], cur: [0, y + 100, 10, 10] })),
});

describe("buildSpanLayoutShift", () => {
  it("is zero-filled when no shift falls in the window", () => {
    expect(buildSpanLayoutShift(span, [shift(500, 0.3), shift(2500, 0.3)])).toEqual({
      score: 0, count: 0, inputExcludedCount: 0, maxValue: 0, sources: [],
    });
  });

  it("sums in-window shifts (inclusive bounds), not the CLS session-window max", () => {
    const r = buildSpanLayoutShift(span, [shift(1000, 0.1), shift(1500, 0.25), shift(2000, 0.05)]);
    expect(r.score).toBe(0.4);
    expect(r.count).toBe(3);
    expect(r.maxValue).toBe(0.25);
  });

  it("excludes shifts after recent input from score, count, maxValue and sources", () => {
    const r = buildSpanLayoutShift(span, [
      shift(1100, 0.2, [["div#a"]]),
      shift(1200, 0.9, [["div#b"]], true),
    ]);
    expect(r).toMatchObject({ score: 0.2, count: 1, inputExcludedCount: 1, maxValue: 0.2 });
    expect(r.sources.map((s) => s.selector)).toEqual(["div#a"]);
  });

  it("aggregates sources per selector: summed entry value, count, first previousRect, last currentRect", () => {
    const r = buildSpanLayoutShift(span, [
      shift(1100, 0.1, [["h1#content", 0], ["p", 5]]),
      shift(1300, 0.2, [["h1#content", 50]]),
    ]);
    expect(r.sources[0]).toEqual({
      selector: "h1#content", value: 0.3, count: 2, previousRect: [0, 0, 10, 10], currentRect: [0, 150, 10, 10],
    });
    expect(r.sources[1]).toMatchObject({ selector: "p", value: 0.1, count: 1 });
  });

  it("counts a selector once per entry even if it appears twice in that entry", () => {
    const r = buildSpanLayoutShift(span, [shift(1100, 0.1, [["p"], ["p"]])]);
    expect(r.sources).toEqual([expect.objectContaining({ selector: "p", value: 0.1, count: 1 })]);
  });

  it("keeps removed nodes under a null selector and caps sources at the top 5 by value", () => {
    const r = buildSpanLayoutShift(span, [
      shift(1100, 0.01, [["a"]]), shift(1101, 0.02, [["b"]]), shift(1102, 0.03, [[null]]),
      shift(1103, 0.04, [["d"]]), shift(1104, 0.05, [["e"]]), shift(1105, 0.06, [["f"]]),
    ]);
    expect(r.sources.map((s) => s.selector)).toEqual(["f", "e", "d", null, "b"]);
  });

  it("rounds score and values to 4 decimals (CLS-scale numbers)", () => {
    const r = buildSpanLayoutShift(span, [shift(1100, 0.123456, [["p"]]), shift(1200, 0.000011)]);
    expect(r.score).toBe(0.1235);
    expect(r.sources[0].value).toBe(0.1235);
  });
});
