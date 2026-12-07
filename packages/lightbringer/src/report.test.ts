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

describe("logSummary's interaction culprit", () => {
  const base = { count: 1, maxDurationMs: 216, type: "click", inputDelayMs: 1, processingMs: 201, presentationMs: 14 };
  const withInteraction = (interaction: SpanReport["interaction"]) => ({ ...spanWith(), interaction }) as SpanReport;

  it("prints the culprit script and the split under the inp line", () => {
    const out = printed([withInteraction({
      ...base,
      scripts: [{ source: "http://localhost:5173/slow-click.js", function: "slowClickHandler", invoker: "BUTTON#slow.onclick", invokerType: "event-listener", intersectingMs: 200, forcedLayoutMs: 3, pauseMs: 0, subpart: "processing-duration" }],
      breakdown: { scriptMs: 197, styleAndLayoutMs: 9, paintMs: 8, unattributedMs: 2 },
    })]);
    expect(out).toMatch(/↳ culprit event-listener \/slow-click\.js:slowClickHandler 200ms in processing-duration \(layout 3ms\)/);
    expect(out).toMatch(/↳ split\s+script 197 \/ layout 9 \/ paint 8 \/ other 2ms/);
    expect(out.indexOf("↳ culprit")).toBeGreaterThan(out.indexOf("click=216ms"));
  });

  it("says when the culprit is outside its frame's 5 longest scripts", () => {
    const out = printed([withInteraction({ ...base, scripts: [{ intersectingMs: 30, forcedLayoutMs: 0, pauseMs: 0, subpart: "input-delay" }], breakdown: { scriptMs: 30, styleAndLayoutMs: 0, paintMs: 0, unattributedMs: 186 } })]);
    expect(out).toContain("↳ culprit script (outside its frame's 5 longest scripts) 30ms in input-delay");
  });

  it("prints neither line for an interaction without attribution", () => {
    const out = printed([withInteraction(base)]);
    expect(out).toMatch(/inp\s+click=216ms/);
    expect(out).not.toMatch(/↳ culprit|↳ split/);
  });
});
