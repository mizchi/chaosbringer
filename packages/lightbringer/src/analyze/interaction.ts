// Why one interaction was slow: ties it to the long animation frames that
// overlap it and splits its time the way web-vitals 6.2.3 splits its INP
// (attribution/onINP.ts attributeLoAFDetails), per span instead of page-wide.
// Pure: consumes epoch-ms records (see accumulator.ts).
import type { LoafScript } from "../browser";
import { round } from "./util";

/**
 * One script's timings inside a long animation frame, already moved onto the epoch
 * clock. Numbers only; produced by PerfAccumulator from `LoafScriptTiming`.
 */
export interface EpochLoafScriptTiming {
  /** script entry startTime, epoch ms */
  epochStart: number;
  /** when the script began executing, epoch ms; absent when the browser reported 0 */
  epochExecutionStart?: number;
  duration: number;
  pauseDuration: number;
  forcedStyleAndLayoutDuration: number;
  /** index into the frame's capped `scripts` list when this script was kept there */
  kept?: number;
}

/**
 * One interaction on the epoch clock, as buildSpanInteraction builds it.
 * epochStart / duration: the worst Event Timing entry's.
 * epochProcessingStart / epochProcessingEnd: the earliest processingStart and the latest
 * processingEnd over every entry whose render time (start + duration) is within 8 ms of
 * the worst entry's: its render-time group, anchored at the worst entry. Not the worst
 * entry's own bounds: on a click that entry is pointerdown/pointerup, whose processing
 * does not cover the click handler.
 */
export interface InteractionTiming {
  epochStart: number;
  duration: number;
  epochProcessingStart: number;
  epochProcessingEnd: number;
}

/** What the join reads from an accumulated LoAF (EpochLoaf satisfies it). */
export interface AttributableLoaf {
  epochStart: number;
  duration: number;
  /** absent when the frame did not render; such a frame adds no frame-level style+layout */
  epochStyleAndLayoutStart?: number;
  /** the frame's capped, named scripts (display list) */
  scripts?: LoafScript[];
  /** every script of the frame, numbers only */
  scriptTimings?: EpochLoafScriptTiming[];
}

export type InteractionSubpart = "input-delay" | "processing-duration" | "presentation-delay";

/** One script that ran inside the interaction's window. */
export interface InteractionScript {
  /** sourceURL; absent when the script is outside its frame's 5 longest (not named) */
  source?: string;
  function?: string;
  invoker?: string;
  invokerType?: string;
  /** in-window time incl. its forced style+layout share (web-vitals' intersectingDuration) */
  intersectingMs: number;
  /** forced style+layout apportioned to the in-window part (counted in styleAndLayoutMs) */
  forcedLayoutMs: number;
  /** the script's pauseDuration (sync XHR, alert …), whole */
  pauseMs: number;
  /** INP phase the script started in */
  subpart: InteractionSubpart;
}

/** Where the interaction's time went (web-vitals' total*Duration, per span). */
export interface InteractionBreakdown {
  scriptMs: number;
  styleAndLayoutMs: number;
  paintMs: number;
  /** nextPaint − start minus the other three (as web-vitals; paintMs can be negative, see below) */
  unattributedMs: number;
}

export interface InteractionAttribution {
  /** top scripts by in-window time; absent when no script was attributed */
  scripts?: InteractionScript[];
  breakdown: InteractionBreakdown;
}

export const INTERACTION_SCRIPTS_MAX = 5;

/**
 * Join an interaction to the LoAFs overlapping
 * [start, min(processingEnd, nextPaint)] and split it. Undefined when no LoAF
 * overlaps: nothing is reported rather than a zero split.
 */
export function attributeInteraction(
  it: InteractionTiming,
  loaf: readonly AttributableLoaf[],
): InteractionAttribution | undefined {
  const start = it.epochStart;
  // web-vitals' clamps (attributeINP), on the bounds of the worst entry's render-time group:
  // on a click the worst entry is pointerdown/pointerup, whose processing does not cover the click handler.
  const processingStart = Math.max(it.epochProcessingStart, start);
  const nextPaint = Math.max(start + it.duration, processingStart);
  const processingEnd = Math.min(it.epochProcessingEnd, nextPaint);
  const frames = loaf
    .filter((l) => l.epochStart + l.duration >= start && l.epochStart <= processingEnd)
    .sort((a, b) => a.epochStart - b.epochStart);
  if (frames.length === 0) return undefined;

  const subpartOf = (t: number): InteractionSubpart =>
    t < processingStart ? "input-delay" : t >= processingEnd ? "presentation-delay" : "processing-duration";

  let scriptMs = 0;
  let styleAndLayoutMs = 0;
  const attributed: InteractionScript[] = [];
  for (const f of frames) {
    // Deliberate departure from web-vitals, which adds end − 0 for a frame that did not render.
    if (f.epochStyleAndLayoutStart !== undefined) {
      styleAndLayoutMs += f.epochStart + f.duration - f.epochStyleAndLayoutStart;
    }
    for (const s of f.scriptTimings ?? []) {
      const end = s.epochStart + s.duration;
      if (end < start) continue;
      const intersecting = end - Math.max(start, s.epochStart);
      // forcedStyleAndLayoutDuration has no timestamps: apportion by the in-window share.
      const forced = s.duration ? (intersecting / s.duration) * s.forcedStyleAndLayoutDuration : 0;
      scriptMs += intersecting - forced;
      styleAndLayoutMs += forced;
      // A script ending exactly at the start adds nothing; web-vitals never names it either.
      if (intersecting <= 0) continue;
      const n = s.kept !== undefined ? f.scripts?.[s.kept] : undefined;
      attributed.push({
        ...(n
          ? { source: n.sourceURL, function: n.sourceFunctionName, invoker: n.invoker, invokerType: n.invokerType }
          : {}),
        intersectingMs: intersecting,
        forcedLayoutMs: forced,
        pauseMs: s.pauseDuration,
        subpart: subpartOf(s.epochStart),
      });
    }
  }

  const last = frames[frames.length - 1];
  const lastEnd = last.epochStart + last.duration;
  // web-vitals: paint only when the last frame reaches presentation. Not clamped, as in
  // web-vitals: negative when the 8 ms-rounded duration ends before that frame does.
  const paintMs = lastEnd >= processingEnd ? nextPaint - lastEnd : 0;
  const unattributedMs = nextPaint - start - scriptMs - styleAndLayoutMs - paintMs;

  const scripts = attributed
    .sort((a, b) => b.intersectingMs - a.intersectingMs)
    .slice(0, INTERACTION_SCRIPTS_MAX)
    .map((s) => ({
      ...s,
      intersectingMs: round(s.intersectingMs),
      forcedLayoutMs: round(s.forcedLayoutMs),
      pauseMs: round(s.pauseMs),
    }));
  return {
    ...(scripts.length > 0 ? { scripts } : {}),
    breakdown: {
      scriptMs: round(scriptMs),
      styleAndLayoutMs: round(styleAndLayoutMs),
      paintMs: round(paintMs),
      unattributedMs: round(unattributedMs),
    },
  };
}
