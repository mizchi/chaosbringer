// Per-span layout shifts from the Layout Instability API (`layout-shift`
// entries). Pure: consumes epoch-shifted records.
//
// `score` is the SUM of the span's shift values that were not caused by recent
// input. It is not CLS: CLS (web-vitals, page-global) is the largest session
// window (shifts < 1 s apart, window <= 5 s). A per-step sum says which step
// moved the layout and by how much; it can exceed the page's CLS when a step
// spans several session windows, or be lower when a window crosses span bounds.
import { inEpochWindow, roundTo, type EpochWindow } from "./util";

/** DOMRect as [x, y, width, height] (CSS px). */
export type Rect = [x: number, y: number, width: number, height: number];

/** One LayoutShiftAttribution, as the collector records it. */
export interface LayoutShiftSource {
  /** short `tag#id.class` of the shifted node; null when the node is gone */
  selector: string | null;
  prev: Rect;
  cur: Rect;
}

/** A layout-shift entry shifted to epoch ms. */
export interface EpochLayoutShift {
  epochStart: number;
  value: number;
  hadRecentInput: boolean;
  sources: LayoutShiftSource[];
}

/**
 * One shifted element aggregated over the span's counted shifts. Sources are
 * grouped by their selector label, so two nodes with the same label (`p`)
 * merge into one source and its rects may come from different nodes.
 */
export interface SpanLayoutShiftSource {
  /** `tag#id.class`; null when the node is gone or has no element to name (printed as "(removed)") */
  selector: string | null;
  /** summed value of the counted entries this element appeared in */
  value: number;
  /** counted entries it appeared in */
  count: number;
  /** its rect before the first of those shifts */
  previousRect: Rect;
  /** its rect after the last of those shifts */
  currentRect: Rect;
}

/** Layout shifts inside a span. Zero-filled when the span had none. */
export interface SpanLayoutShift {
  /** sum of counted shift values (hadRecentInput excluded) — not CLS, see header */
  score: number;
  /** counted shifts (hadRecentInput === false) */
  count: number;
  /** shifts in the span skipped because they followed input within 500 ms */
  inputExcludedCount: number;
  /** largest single counted shift value */
  maxValue: number;
  /** top LAYOUT_SHIFT_SOURCES_MAX elements by summed value */
  sources: SpanLayoutShiftSource[];
}

export const LAYOUT_SHIFT_SOURCES_MAX = 5;

/** CLS-scale numbers need more than the report's usual 0.1 rounding. */
export const SHIFT_DIGITS = 4;

export function buildSpanLayoutShift(
  span: EpochWindow,
  shifts: readonly EpochLayoutShift[],
): SpanLayoutShift {
  const inWindow = shifts
    .filter((e) => inEpochWindow(e.epochStart, span))
    .sort((a, b) => a.epochStart - b.epochStart);
  let score = 0;
  let count = 0;
  let inputExcludedCount = 0;
  let maxValue = 0;
  const bySelector = new Map<string | null, SpanLayoutShiftSource>();
  for (const e of inWindow) {
    if (e.hadRecentInput) {
      inputExcludedCount++;
      continue;
    }
    count++;
    score += e.value;
    if (e.value > maxValue) maxValue = e.value;
    const seen = new Set<string | null>();
    for (const src of e.sources) {
      if (seen.has(src.selector)) continue;
      seen.add(src.selector);
      const agg = bySelector.get(src.selector);
      if (agg) {
        agg.value += e.value;
        agg.count++;
        agg.currentRect = [...src.cur];
      } else {
        bySelector.set(src.selector, {
          selector: src.selector,
          value: e.value,
          count: 1,
          previousRect: [...src.prev],
          currentRect: [...src.cur],
        });
      }
    }
  }
  // Highest value first, then most shifts; the stable sort keeps first-seen
  // order among sources equal on both.
  const sources = [...bySelector.values()]
    .sort((a, b) => b.value - a.value || b.count - a.count)
    .slice(0, LAYOUT_SHIFT_SOURCES_MAX)
    .map((s) => ({ ...s, value: roundTo(s.value, SHIFT_DIGITS) }));
  return { score: roundTo(score, SHIFT_DIGITS), count, inputExcludedCount, maxValue: roundTo(maxValue, SHIFT_DIGITS), sources };
}
