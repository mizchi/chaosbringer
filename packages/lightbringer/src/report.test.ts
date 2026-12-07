import { describe, expect, it, vi } from "vitest";
import { logSummary } from "./report";
import { BUDGET_METRIC, type PerfReport, type SpanReport } from "./report-types";

const spanWith = (layoutShift?: SpanReport["layoutShift"]): SpanReport =>
  ({
    name: "load",
    durationMs: 100,
    capped: false,
    network: { busyMs: 0, requestCount: 0, waves: 0, encodedKB: 0, byInitiator: [], thirdParty: { requestCount: 0, encodedKB: 0, busyMs: 0, byDomain: [] } },
    cpu: { blockingMs: 0, longTaskCount: 0, maxLongTaskMs: 0, loafCount: 0, maxLoafBlockingMs: 0 },
    render: { recalcStyleCount: 0, recalcStyleMs: 0, layoutCount: 0, layoutMs: 0, nodes: 0, scriptMs: 0 },
    memory: { jsHeapUsedMB: 0, jsHeapDeltaMB: 0, arrayBuffers: 0, domNodes: 0, jsEventListeners: 0, listenersDelta: 0, documentsDelta: 0 },
    traceWindowUs: [0, 0],
    ...(layoutShift ? { layoutShift } : {}),
  }) as unknown as SpanReport;

const printed = (spans: SpanReport[]) => {
  const report = {
    title: "t", url: "http://x/", vitals: {}, spans, appSpans: [],
    network: { totalRequests: 0, totalEncodedKB: 0, fromCacheCount: 0, thirdParty: { requestCount: 0, encodedKB: 0, byDomain: [] } },
  } as unknown as PerfReport;
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    logSummary(report);
    // The palette follows FORCE_COLOR / a TTY; match the plain text.
    // oxlint-disable-next-line no-control-regex -- ESC is what the palette emits
    return spy.mock.calls.map((c) => String(c[0])).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  } finally {
    spy.mockRestore();
  }
};

describe("logSummary's cls line", () => {
  it("prints the span's shift score, count and top selectors when it shifted", () => {
    const out = printed([
      spanWith({
        score: 0.3123, count: 2, inputExcludedCount: 1, maxValue: 0.3,
        sources: [
          { selector: "h1#content", value: 0.3, count: 2, previousRect: [0, 0, 1, 1], currentRect: [0, 9, 1, 1] },
          { selector: null, value: 0.01, count: 1, previousRect: [0, 0, 1, 1], currentRect: [0, 9, 1, 1] },
        ],
      }),
    ]);
    expect(out).toMatch(/cls\s+score=0\.3123\s+2 shifts\s+max=0\.3/);
    expect(out).toContain("[h1#content, (removed)]");
    expect(out).toContain("1 after input");
  });

  it("prints no cls line for a span with no counted shift, or without layoutShift", () => {
    expect(printed([spanWith({ score: 0, count: 0, inputExcludedCount: 2, maxValue: 0, sources: [] }), spanWith()])).not.toMatch(/\bcls\s+score/);
  });
});

describe("BUDGET_METRIC.layoutShift", () => {
  it("reads the span's layoutShift score, undefined when unmeasured", () => {
    expect(BUDGET_METRIC.layoutShift(spanWith({ score: 0.2, count: 1, inputExcludedCount: 0, maxValue: 0.2, sources: [] }))).toBe(0.2);
    expect(BUDGET_METRIC.layoutShift(spanWith())).toBeUndefined();
  });
});

describe("logSummary's lcp line", () => {
  const printedVitals = (vitals: PerfReport["vitals"]) => {
    const report = {
      title: "t", url: "http://x/", vitals, spans: [], appSpans: [],
      network: { totalRequests: 0, totalEncodedKB: 0, fromCacheCount: 0, thirdParty: { requestCount: 0, encodedKB: 0, byDomain: [] } },
    } as unknown as PerfReport;
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      logSummary(report);
      // oxlint-disable-next-line no-control-regex -- ESC is what the palette emits
      return spy.mock.calls.map((c) => String(c[0])).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
    } finally {
      spy.mockRestore();
    }
  };
  it("names the LCP element from attribution.target (web-vitals 5+ name)", () => {
    const out = printedVitals({ LCP: { value: 900, rating: "good", attribution: { timeToFirstByte: 100, resourceLoadDelay: 0, resourceLoadDuration: 0, elementRenderDelay: 800, target: "img#hero" } } });
    expect(out).toMatch(/lcp ttfb=100 .*<img#hero>/);
  });
  it("still names it from a saved report's element", () => {
    const out = printedVitals({ LCP: { value: 900, rating: "good", attribution: { timeToFirstByte: 100, elementRenderDelay: 800, element: "h1" } } });
    expect(out).toContain("<h1>");
  });
});
