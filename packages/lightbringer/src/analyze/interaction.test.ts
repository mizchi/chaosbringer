import { describe, expect, it } from "vitest";
import type { LoafScript } from "../browser";
import { attributeInteraction, type AttributableLoaf, type EpochLoafScriptTiming, type InteractionTiming } from "./interaction";

const it0: InteractionTiming = { epochStart: 1000, duration: 200, epochProcessingStart: 1030, epochProcessingEnd: 1150 };
const named = (fn: string, duration: number): LoafScript => ({
  sourceURL: `http://x.test/${fn}.js`, sourceFunctionName: fn, invoker: "BUTTON#go.onclick", invokerType: "event-listener",
  duration, forcedStyleAndLayoutDuration: 0,
});
const t = (epochStart: number, duration: number, forced = 0, kept?: number, pauseDuration = 0): EpochLoafScriptTiming => ({
  epochStart, duration, pauseDuration, forcedStyleAndLayoutDuration: forced, ...(kept !== undefined ? { kept } : {}),
});

// The table in the plan, verbatim.
const L0: AttributableLoaf = { epochStart: 900, duration: 120, epochStyleAndLayoutStart: 1010, scripts: [named("b", 40), named("a", 60)], scriptTimings: [t(905, 60, 10, 1), t(970, 40, 8, 0)] };
const L1: AttributableLoaf = { epochStart: 1020, duration: 140, epochStyleAndLayoutStart: 1140, scripts: [named("c", 100), named("d", 6)], scriptTimings: [t(1030, 100, 20, 0, 3), t(1132, 6, 0, 1)] };
const L2: AttributableLoaf = { epochStart: 1170, duration: 60, epochStyleAndLayoutStart: 1220, scripts: [named("e", 20)], scriptTimings: [t(1172, 20, 0, 0)] };

/** web-vitals 6.2.3 attributeLoAFDetails, transcribed (onINP.ts ~l.301-394), on the same inputs. */
function webVitalsTotals(i: InteractionTiming, loafs: AttributableLoaf[]) {
  const interactionTime = i.epochStart;
  const processingStart = Math.max(i.epochProcessingStart, interactionTime);
  const nextPaintTime = Math.max(interactionTime + i.duration, processingStart);
  const processingEnd = Math.min(i.epochProcessingEnd, nextPaintTime);
  const inputDelay = processingStart - interactionTime;
  const processingDuration = processingEnd - processingStart;
  const entries = loafs.filter((l) => !(l.epochStart + l.duration < interactionTime) && !(l.epochStart > processingEnd));
  let script = 0, sl = 0, paint = 0;
  for (const l of entries) {
    sl += l.epochStart + l.duration - l.epochStyleAndLayoutStart!;
    for (const s of l.scriptTimings ?? []) {
      const end = s.epochStart + s.duration;
      if (end < interactionTime) continue;
      const x = end - Math.max(interactionTime, s.epochStart);
      const f = s.duration ? (x / s.duration) * s.forcedStyleAndLayoutDuration : 0;
      script += x - f;
      sl += f;
    }
  }
  const last = entries.at(-1);
  const lastEnd = last ? last.epochStart + last.duration : 0;
  if (lastEnd >= interactionTime + inputDelay + processingDuration) paint = nextPaintTime - lastEnd;
  return { script, sl, paint, unattributed: nextPaintTime - interactionTime - script - sl - paint };
}

describe("attributeInteraction", () => {
  it("an interaction overlapping no LoAF: no culprit, no split, nothing invented", () => {
    expect(attributeInteraction(it0, [])).toBeUndefined();
    expect(attributeInteraction(it0, [L2])).toBeUndefined(); // L2 starts after processing ends
    expect(attributeInteraction(it0, [{ epochStart: 800, duration: 150 }])).toBeUndefined(); // ends before the interaction
  });

  it("an interaction overlapping one LoAF", () => {
    const a = attributeInteraction(it0, [L1])!;
    expect(a.scripts!.map((s) => s.function)).toEqual(["c", "d"]);
    expect(a.scripts![0]).toEqual({
      source: "http://x.test/c.js", function: "c", invoker: "BUTTON#go.onclick", invokerType: "event-listener",
      intersectingMs: 100, forcedLayoutMs: 20, pauseMs: 3, subpart: "processing-duration",
    });
    // script 80 + 6; style+layout 20 + 20; paint 1200 - 1160; rest
    expect(a.breakdown).toEqual({ scriptMs: 86, styleAndLayoutMs: 40, paintMs: 40, unattributedMs: 34 });
  });

  it("an interaction overlapping several LoAFs: hand-computed totals match web-vitals' formula within 1 ms", () => {
    const a = attributeInteraction(it0, [L2, L0, L1])!; // unsorted input
    const hand = { scriptMs: 94, styleAndLayoutMs: 52, paintMs: 40, unattributedMs: 14 };
    const wv = webVitalsTotals(it0, [L0, L1, L2]);
    for (const [k, v] of Object.entries(hand)) expect(Math.abs(a.breakdown[k as keyof typeof hand] - v)).toBeLessThanOrEqual(1);
    expect(Math.abs(a.breakdown.scriptMs - wv.script)).toBeLessThanOrEqual(1);
    expect(Math.abs(a.breakdown.styleAndLayoutMs - wv.sl)).toBeLessThanOrEqual(1);
    expect(Math.abs(a.breakdown.paintMs - wv.paint)).toBeLessThanOrEqual(1);
    expect(Math.abs(a.breakdown.unattributedMs - wv.unattributed)).toBeLessThanOrEqual(1);
    expect(a.scripts!.map((s) => [s.function, s.intersectingMs, s.subpart])).toEqual([
      ["c", 100, "processing-duration"],
      ["b", 10, "input-delay"],
      ["d", 6, "processing-duration"],
    ]);
  });

  it("equal in-window time: the earlier frame's script is the culprit, as web-vitals' strict > picks it", () => {
    const A: AttributableLoaf = { epochStart: 1000, duration: 80, epochStyleAndLayoutStart: 1070, scripts: [named("first", 30)], scriptTimings: [t(1010, 30, 0, 0)] };
    const B: AttributableLoaf = { epochStart: 1090, duration: 60, epochStyleAndLayoutStart: 1140, scripts: [named("second", 30)], scriptTimings: [t(1100, 30, 0, 0)] };
    const a = attributeInteraction(it0, [B, A])!; // unsorted input
    expect(a.scripts!.map((s) => s.function)).toEqual(["first", "second"]);
  });

  it("scripts outside the interaction's window are not attributed to it", () => {
    const a = attributeInteraction(it0, [L0, L1, L2])!;
    const fns = a.scripts!.map((s) => s.function);
    expect(fns).not.toContain("a"); // ended before the interaction started
    expect(fns).not.toContain("e"); // in a LoAF that starts after processing ends
  });

  it("a script that starts before the interaction counts only its in-window part", () => {
    const a = attributeInteraction(it0, [L0])!;
    expect(a.scripts![0]).toMatchObject({ function: "b", intersectingMs: 10, forcedLayoutMs: 2, subpart: "input-delay" });
    expect(a.breakdown.scriptMs).toBe(8);
  });

  it("forced layout is counted once: moved from script to style+layout, never added again", () => {
    const loaf: AttributableLoaf = {
      epochStart: 1000, duration: 160, epochStyleAndLayoutStart: 1150, forcedLayout: 999,
      scripts: [named("f", 50)], scriptTimings: [t(1040, 50, 20, 0)],
    } as AttributableLoaf;
    const a = attributeInteraction(it0, [loaf])!;
    expect(a.breakdown.scriptMs).toBe(30);
    expect(a.breakdown.styleAndLayoutMs).toBe(30); // 10 frame + 20 forced; the frame's forcedLayout total is not read
    const { scriptMs, styleAndLayoutMs, paintMs, unattributedMs } = a.breakdown;
    expect(scriptMs + styleAndLayoutMs + paintMs + unattributedMs).toBe(200);
    expect(a.scripts![0].forcedLayoutMs).toBe(20);
  });

  it("paint is 0 when the last LoAF ends before processing ends", () => {
    const loaf: AttributableLoaf = { epochStart: 1000, duration: 100, epochStyleAndLayoutStart: 1090, scripts: [named("g", 60)], scriptTimings: [t(1020, 60, 0, 0)] };
    expect(attributeInteraction(it0, [loaf])!.breakdown.paintMs).toBe(0);
  });

  it("a LoAF with more than 5 scripts still counts the straddling script outside the top 5", () => {
    // kept 5 = the five longest (40, 30, 20, 10, 9); the 6 ms one straddles the start and is not kept
    const durations = [40, 30, 20, 10, 9];
    const loaf: AttributableLoaf = {
      epochStart: 990, duration: 160, epochStyleAndLayoutStart: 1145,
      scripts: durations.map((d) => named(`k${d}`, d)),
      scriptTimings: [t(995, 6), ...durations.map((d, k) => t(1001 + k * 25, d, 0, k)), t(1140, 1)],
    };
    const a = attributeInteraction(it0, [loaf])!;
    // straddler counts 1001 - 1000 = 1 ms; every kept script fully in window; the last 1 ms too
    expect(a.breakdown.scriptMs).toBe(1 + 40 + 30 + 20 + 10 + 9 + 1);
    expect(a.scripts).toHaveLength(5);
    expect(a.scripts!.every((s) => s.function?.startsWith("k"))).toBe(true);
  });

  it("names what can be named: an unkept script that ranks in the top 5 is listed without names", () => {
    const loaf: AttributableLoaf = { epochStart: 1000, duration: 160, epochStyleAndLayoutStart: 1150, scripts: [named("big", 80)], scriptTimings: [t(1010, 80, 0, 0), t(1095, 30)] };
    const a = attributeInteraction(it0, [loaf])!;
    expect(a.scripts![1]).toEqual({ intersectingMs: 30, forcedLayoutMs: 0, pauseMs: 0, subpart: "processing-duration" });
  });

  it("a LoAF without styleAndLayoutStart adds no frame style+layout (web-vitals would add end − 0)", () => {
    // Intended difference: webVitalsTotals does not apply to a frame that did not render.
    const loaf: AttributableLoaf = { epochStart: 1000, duration: 160, scripts: [named("h", 50)], scriptTimings: [t(1040, 50, 10, 0)] };
    expect(attributeInteraction(it0, [loaf])!.breakdown.styleAndLayoutMs).toBe(10);
  });

  it("a LoAF with no scripts gives a split but no scripts list", () => {
    const a = attributeInteraction(it0, [{ epochStart: 1000, duration: 160, epochStyleAndLayoutStart: 1140 }])!;
    expect("scripts" in a).toBe(false);
    expect(a.breakdown).toEqual({ scriptMs: 0, styleAndLayoutMs: 20, paintMs: 40, unattributedMs: 140 });
  });

  it("paint is negative when the rounded duration ends before the last LoAF, as in web-vitals", () => {
    const loaf: AttributableLoaf = { epochStart: 1100, duration: 120, epochStyleAndLayoutStart: 1200 }; // ends 1220 > nextPaint 1200
    const a = attributeInteraction(it0, [loaf])!;
    // paint 1200 - 1220; unattributed 200 - 0 - 20 - (-20)
    expect(a.breakdown).toEqual({ scriptMs: 0, styleAndLayoutMs: 20, paintMs: -20, unattributedMs: 200 });
    const wv = webVitalsTotals(it0, [loaf]);
    expect(Math.abs(a.breakdown.scriptMs - wv.script)).toBeLessThanOrEqual(1);
    expect(Math.abs(a.breakdown.styleAndLayoutMs - wv.sl)).toBeLessThanOrEqual(1);
    expect(Math.abs(a.breakdown.paintMs - wv.paint)).toBeLessThanOrEqual(1);
    expect(Math.abs(a.breakdown.unattributedMs - wv.unattributed)).toBeLessThanOrEqual(1);
  });

  it("a script ending exactly at the interaction's start is not listed", () => {
    const loaf: AttributableLoaf = { epochStart: 900, duration: 160, epochStyleAndLayoutStart: 1040, scripts: [named("z", 100)], scriptTimings: [t(900, 100, 0, 0)] };
    const a = attributeInteraction(it0, [loaf])!;
    expect("scripts" in a).toBe(false);
    expect(a.breakdown.scriptMs).toBe(0);
  });
});
