// User-perceived performance analysis. Web-vitals attribution sub-parts
// (pickAttribution), per-span INP from Event Timing (buildSpanInteraction), and
// frame cadence from a rAF probe (buildSpanFrames). Pure: consumes plain records.
import { attributeInteraction, type AttributableLoaf, type InteractionBreakdown, type InteractionScript } from "./interaction";
import { inEpochWindow, round, type EpochWindow } from "./util";

export interface VitalSample {
  value: number;
  rating: string;
  attribution: Record<string, unknown>;
}

/**
 * Responsiveness of the interactions inside a span (per-step INP). web-vitals
 * reports one page-global worst INP; this attributes the worst interaction to the
 * span it happened in and breaks it into the three INP phases, so you can see
 * which step is janky and why. Sourced from the Event Timing API
 * (interactionId > 0 entries). Undefined for spans with no interaction.
 */
export interface SpanInteraction {
  /** interactions (interactionId>0 event-timing entries) in the span */
  count: number;
  /** worst interaction's total latency (input → next paint), ms — the span's INP */
  maxDurationMs: number;
  /** event type of the worst interaction (click / keydown / pointerup / …) */
  type: string;
  /** time before the handler ran (main thread busy) */
  inputDelayMs: number;
  /** time spent in the event handlers */
  processingMs: number;
  /** time from handlers done to the next paint */
  presentationMs: number;
  /**
   * Scripts that ran in the worst interaction's window, the longest first (top
   * 5); the first is the culprit. Absent when no overlapping LoAF reported a
   * script in the window.
   */
  scripts?: InteractionScript[];
  /**
   * Where the worst interaction's time went, split as web-vitals 6.2.3 splits
   * INP. Absent when no LoAF overlaps it (browser without LoAF, or a short frame).
   */
  breakdown?: InteractionBreakdown;
}

/**
 * Frame cadence during a span (animation smoothness), from a rAF probe. A static
 * span sits near display refresh with no drops; a janky pan/scroll shows dropped
 * frames and a long worst-frame. The quantity-side render metrics (paint/gpu) say
 * how much work; this says whether it actually rendered smoothly.
 */
export interface SpanFrames {
  count: number;
  /** missed display frames (each gap counts floor(gap/16.7)-1) */
  droppedFrames: number;
  /** longest gap between frames (ms) — the worst hitch */
  longestFrameMs: number;
  /** effective frames per second over the span */
  fps: number;
}

/** Event Timing entry shifted to epoch ms (interactionId>0 interactions). */
export interface EpochEvent {
  epochStart: number;
  duration: number;
  type: string;
  start: number;
  processingStart: number;
  processingEnd: number;
}

/** Keep only the attribution fields that matter per metric (drops noise). */
export function pickAttribution(
  name: string,
  attr: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!attr) return {};
  const keys: Record<string, string[]> = {
    LCP: [
      "target",
      "url",
      "timeToFirstByte",
      "resourceLoadDelay",
      "resourceLoadDuration",
      "elementRenderDelay",
    ],
    INP: [
      "interactionTarget",
      "interactionType",
      "inputDelay",
      "processingDuration",
      "presentationDelay",
      "totalScriptDuration",
      "totalStyleAndLayoutDuration",
      "totalPaintDuration",
      "totalUnattributedDuration",
      "longestScriptSource",
      "longestScriptFunction",
      "longestScriptInvoker",
      "longestScriptInvokerType",
      "longestScriptDuration",
      "longestScriptIntersectingDuration",
      "longestScriptSubpart",
    ],
    CLS: ["largestShiftTarget", "largestShiftValue"],
  };
  const wanted = keys[name];
  if (!wanted) return {};
  const out: Record<string, unknown> = {};
  for (const k of wanted) {
    if (attr[k] !== undefined) out[k] = attr[k];
  }
  return out;
}

/** Worst interaction in the span window, split into the three INP phases. */
export function buildSpanInteraction(
  span: EpochWindow,
  events: EpochEvent[],
  loaf: readonly AttributableLoaf[] = [],
): SpanInteraction | undefined {
  const inWindow = events.filter((e) => inEpochWindow(e.epochStart, span));
  if (inWindow.length === 0) return undefined;
  let worst = inWindow[0];
  for (const e of inWindow) if (e.duration > worst.duration) worst = e;
  // processingStart / processingEnd are on the event's document clock, like `start`.
  // The join's processing bounds span the worst entry's render-time group (events
  // presented within 8 ms of it), like web-vitals' groupEntriesByRenderTime:
  // on a click the worst entry is pointerdown/pointerup, not the click (Ruling R3).
  // Unlike web-vitals, the group is anchored at the worst entry rather than built up
  // in dispatch order; the two differ only when a frame's events spread > 8 ms.
  // Also unlike web-vitals, only interactionId > 0 entries reach here (the collector
  // drops the rest), so non-interaction events in the same frame are not grouped.
  const renderEnd = worst.epochStart + worst.duration;
  const group = inWindow.filter((e) => Math.abs(e.epochStart + e.duration - renderEnd) <= 8);
  const epochOf = (e: EpochEvent, t: number) => e.epochStart + (t - e.start);
  const attribution = attributeInteraction(
    {
      epochStart: worst.epochStart,
      duration: worst.duration,
      epochProcessingStart: Math.min(...group.map((e) => epochOf(e, e.processingStart))),
      epochProcessingEnd: Math.max(...group.map((e) => epochOf(e, e.processingEnd))),
    },
    loaf,
  );
  return {
    count: inWindow.length,
    maxDurationMs: round(worst.duration),
    type: worst.type,
    inputDelayMs: round(worst.processingStart - worst.start),
    processingMs: round(worst.processingEnd - worst.processingStart),
    presentationMs: round(worst.start + worst.duration - worst.processingEnd),
    ...(attribution?.scripts ? { scripts: attribution.scripts } : {}),
    ...(attribution ? { breakdown: attribution.breakdown } : {}),
  };
}

/** Frame cadence inside the span window (16.7ms = one 60Hz frame). */
export function buildSpanFrames(
  span: EpochWindow,
  frameEpochs: number[],
): SpanFrames | undefined {
  const inWindow = frameEpochs
    .filter((t) => inEpochWindow(t, span))
    .sort((a, b) => a - b);
  if (inWindow.length < 2) return undefined;
  let dropped = 0;
  let longest = 0;
  for (let i = 1; i < inWindow.length; i++) {
    const dt = inWindow[i] - inWindow[i - 1];
    if (dt > longest) longest = dt;
    const missed = Math.round(dt / 16.67) - 1;
    if (missed > 0) dropped += missed;
  }
  const seconds = (inWindow[inWindow.length - 1] - inWindow[0]) / 1000;
  return {
    count: inWindow.length,
    droppedFrames: dropped,
    longestFrameMs: round(longest),
    fps: seconds > 0 ? round((inWindow.length - 1) / seconds) : 0,
  };
}
