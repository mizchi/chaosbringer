import type { TraceEvent } from "./render";

/**
 * Chromium's CompositorAnimations::FailureReason bits (third_party/blink/
 * renderer/core/animation/compositor_animations.h), by bit index. A bit not
 * listed reads "bit N": the enum grows with Chromium, and a wrong name is worse
 * than a number.
 */
const FAILURE_REASONS: Record<number, string> = {
  0: "AcceleratedAnimationsDisabled",
  1: "EffectSuppressedByDevtools",
  2: "InvalidAnimationOrEffect",
  3: "EffectHasUnsupportedTimingParameters",
  4: "EffectHasNonReplaceCompositeMode",
  5: "TargetHasInvalidCompositingState",
  6: "TargetHasIncompatibleAnimations",
  7: "TargetHasCSSOffset",
  9: "AnimationAffectsNonCSSProperties",
  10: "TransformRelatedPropertyCannotBeAcceleratedOnTarget",
  11: "TransformRelatedPropertyDependsOnBoxSize",
  12: "FilterRelatedPropertyMayMovePixels",
  13: "UnsupportedCSSProperty",
  15: "MixedKeyframeValueTypes",
  16: "TimelineSourceHasInvalidCompositingState",
  17: "AnimationHasNoVisibleChange",
  18: "AffectsImportantProperty",
  19: "SVGTargetHasIndependentTransformProperty",
};

/** The FailureReason names set in a `compositeFailed` bitmask, lowest bit first. */
export function compositeFailureReasons(mask: number): string[] {
  const out: string[] = [];
  for (let bit = 0; bit < 31; bit++) {
    if (mask & (1 << bit)) out.push(FAILURE_REASONS[bit] ?? `bit ${bit}`);
  }
  return out;
}

/** An animation that ran on the main thread instead of the compositor. */
export interface NonCompositedAnimation {
  /** the animation's name (a CSS animation's keyframes, a transition's property); "(unnamed)" when it has none */
  name: string;
  /** the animated element as the trace names it, e.g. `DIV id='hero' class='slide'` */
  node: string;
  /** the CSS properties the compositor cannot animate, when Chromium named them */
  unsupportedProperties: string[];
  /** why it was not composited (see compositeFailureReasons) */
  reasons: string[];
}

/** Layers in the page's last layer tree, from the LayerTree domain. */
export interface LayerStats {
  count: number;
  /** compositing reasons over the layers that were asked, most common first */
  reasons: Array<{ reason: string; count: number }>;
}

export interface CompositingReport {
  /** the first 20 animations that failed to composite, in the order they started */
  nonCompositedAnimations?: NonCompositedAnimation[];
  /** how many failed, when more than the 20 listed */
  nonCompositedCount?: number;
  layers?: LayerStats;
}

const MAX_ANIMATIONS = 20;

interface AnimationTraceData {
  displayName?: string;
  nodeName?: string;
  compositeFailed?: number;
  unsupportedProperties?: string[];
}

const idOf = (e: TraceEvent): string | undefined => {
  const x = e as TraceEvent & { id?: string; id2?: { local?: string; global?: string } };
  return x.id2?.local ?? x.id2?.global ?? x.id;
};

/**
 * Non-composited animations from blink.animations trace events, and layer
 * counts from the LayerTree domain. Undefined when neither has anything.
 */
export function buildCompositing(
  animationEvents: readonly TraceEvent[],
  layers?: { count: number; reasons: Record<string, number> },
): CompositingReport | undefined {
  const byId = new Map<string, { name: string; node: string; mask: number; props: Set<string> }>();
  for (const e of animationEvents) {
    if (e.name !== "Animation") continue;
    const id = idOf(e);
    if (id === undefined) continue;
    const data = ((e as TraceEvent & { args?: { data?: AnimationTraceData } }).args?.data ?? {}) as AnimationTraceData;
    let a = byId.get(id);
    if (!a) byId.set(id, (a = { name: "", node: "", mask: 0, props: new Set() }));
    if (e.ph === "b") {
      a.name = data.displayName || a.name;
      a.node = data.nodeName || a.node;
    }
    if (typeof data.compositeFailed === "number") a.mask |= data.compositeFailed;
    for (const p of data.unsupportedProperties ?? []) a.props.add(p);
  }
  const failed = [...byId.values()].filter((a) => a.mask !== 0);
  const report: CompositingReport = {};
  if (failed.length > 0) {
    report.nonCompositedAnimations = failed.slice(0, MAX_ANIMATIONS).map((a) => ({
      name: a.name || "(unnamed)",
      node: a.node,
      unsupportedProperties: [...a.props],
      reasons: compositeFailureReasons(a.mask),
    }));
    if (failed.length > MAX_ANIMATIONS) report.nonCompositedCount = failed.length;
  }
  if (layers && layers.count > 0) {
    report.layers = {
      count: layers.count,
      reasons: Object.entries(layers.reasons)
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    };
  }
  return Object.keys(report).length > 0 ? report : undefined;
}
