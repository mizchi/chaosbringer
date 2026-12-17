import { describe, expect, it } from "vitest";
import { buildCompositing, compositeFailureReasons } from "./compositing";
import type { TraceEvent } from "./render";

// Recorded shapes (Chromium 159, category blink.animations): an async "b"
// event names the animation and its element; an "n" event with the same id
// carries compositeFailed (a FailureReason bitmask) when it could not run on
// the compositor.
const begin = (local: string, displayName: string, nodeName: string): TraceEvent =>
  ({ name: "Animation", ph: "b", ts: 1, id2: { local }, args: { data: { displayName, id: "1", name: "", nodeId: 2, nodeName, state: "running" } } }) as unknown as TraceEvent;
const failed = (local: string, compositeFailed: number, unsupportedProperties?: string[]): TraceEvent =>
  ({ name: "Animation", ph: "n", ts: 2, id2: { local }, args: { data: { compositeFailed, ...(unsupportedProperties ? { unsupportedProperties } : {}) } } }) as unknown as TraceEvent;
const running = (local: string): TraceEvent =>
  ({ name: "Animation", ph: "n", ts: 3, id2: { local }, args: { data: { state: "running" } } }) as unknown as TraceEvent;

describe("compositeFailureReasons", () => {
  it("names the bits of the observed left animation and keeps unknown bits as numbers", () => {
    expect(compositeFailureReasons(8224)).toEqual(["TargetHasInvalidCompositingState", "UnsupportedCSSProperty"]);
    expect(compositeFailureReasons(1 << 30)).toEqual(["bit 30"]);
    expect(compositeFailureReasons(0)).toEqual([]);
  });
});

describe("buildCompositing", () => {
  it("reports the animations that failed to composite, with their element and properties", () => {
    const events = [
      begin("0x16", "slideT", "DIV id='B' class='b'"),
      begin("0x18", "slideLeft", "DIV id='A' class='a'"),
      failed("0x18", 8224, ["left"]),
      running("0x16"),
      running("0x18"),
    ];
    expect(buildCompositing(events)).toEqual({
      nonCompositedAnimations: [
        { name: "slideLeft", node: "DIV id='A' class='a'", unsupportedProperties: ["left"], reasons: ["TargetHasInvalidCompositingState", "UnsupportedCSSProperty"] },
      ],
    });
  });

  it("merges an animation's repeated failures and keeps the first 20 animations with a count", () => {
    const repeated = [begin("0x1", "pulse", "DIV"), failed("0x1", 1 << 13, ["top"]), failed("0x1", 1 << 13, ["width"])];
    expect(buildCompositing(repeated)?.nonCompositedAnimations).toEqual([
      { name: "pulse", node: "DIV", unsupportedProperties: ["top", "width"], reasons: ["UnsupportedCSSProperty"] },
    ]);
    const many = Array.from({ length: 25 }, (_, i) => [begin(`0x${i}`, `a${i}`, "DIV"), failed(`0x${i}`, 1 << 13, ["left"])]).flat();
    const c = buildCompositing(many)!;
    expect(c.nonCompositedAnimations).toHaveLength(20);
    expect(c.nonCompositedCount).toBe(25);
  });

  it("reports the layer count and why layers exist, most common reason first", () => {
    const layers = { count: 35, reasons: { WillChangeTransform: 30, Viewport: 1, OverflowScrolling: 2 } };
    expect(buildCompositing([], layers)).toEqual({
      layers: { count: 35, reasons: [{ reason: "WillChangeTransform", count: 30 }, { reason: "OverflowScrolling", count: 2 }, { reason: "Viewport", count: 1 }] },
    });
  });

  it("is absent with nothing to report", () => {
    expect(buildCompositing([begin("0x1", "ok", "DIV"), running("0x1")])).toBeUndefined();
  });
});
