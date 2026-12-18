import { describe, expect, it, vi } from "vitest";
import { buildReport, logSummary } from "./report";
import { BUDGET_METRIC, type PerfReport, type SpanReport } from "./report-types";
import type { AccumulatedEntries } from "./accumulator";
import type { RawSpan } from "./controller";
import type { NetReq } from "./analyze/network";
import type { NetworkAdviceKind } from "./analyze/network-audit";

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

const summaryOf = (report: PerfReport): string => {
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

const printed = (spans: SpanReport[], extra: Partial<PerfReport> = {}) =>
  summaryOf({
    title: "t", url: "http://x/", vitals: {}, spans, appSpans: [],
    network: { totalRequests: 0, totalEncodedKB: 0, fromCacheCount: 0, thirdParty: { requestCount: 0, encodedKB: 0, byDomain: [] } },
    ...extra,
  } as unknown as PerfReport);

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
  it("names the LCP element from attribution.target (web-vitals 5+ name)", () => {
    const out = printed([], { vitals: { LCP: { value: 900, rating: "good", attribution: { timeToFirstByte: 100, resourceLoadDelay: 0, resourceLoadDuration: 0, elementRenderDelay: 800, target: "img#hero" } } } });
    expect(out).toMatch(/lcp ttfb=100 .*<img#hero>/);
  });
  it("still names it from a saved report's element", () => {
    const out = printed([], { vitals: { LCP: { value: 900, rating: "good", attribution: { timeToFirstByte: 100, elementRenderDelay: 800, element: "h1" } } } });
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

  it("falls back to \"script\" when the collector gave an empty invokerType", () => {
    const out = printed([withInteraction({ ...base, scripts: [{ source: "http://x/a.js", function: "f", invoker: "", invokerType: "", intersectingMs: 30, forcedLayoutMs: 0, pauseMs: 0, subpart: "input-delay" }], breakdown: { scriptMs: 30, styleAndLayoutMs: 0, paintMs: 0, unattributedMs: 186 } })]);
    expect(out).toContain("↳ culprit script /a.js:f 30ms in input-delay");
  });

  it("prints neither line for an interaction without attribution", () => {
    const out = printed([withInteraction(base)]);
    expect(out).toMatch(/inp\s+click=216ms/);
    expect(out).not.toMatch(/↳ culprit|↳ split/);
  });
});

const T = 1_700_000_000_000;
const rawSpan: RawSpan = {
  name: "load",
  startEpochMs: T,
  endEpochMs: T + 500,
  capped: false,
  render: { recalcStyleCount: 0, recalcStyleMs: 0, layoutCount: 0, layoutMs: 0, nodes: 0, scriptMs: 0 },
  memory: { jsHeapUsedMB: 0, jsHeapDeltaMB: 0, arrayBuffers: 0, domNodes: 0, jsEventListeners: 0, listenersDelta: 0, documentsDelta: 0 },
  traceStartUs: 0,
  traceEndUs: 0,
};
const entriesWithLcp = (lcpUrl?: string): AccumulatedEntries => ({
  longTasks: [], loaf: [], events: [], frames: [], measures: [],
  documents: [{
    url: "http://x.test/",
    timeOrigin: T,
    vitals: lcpUrl
      ? { LCP: { name: "LCP", value: 900, rating: "good", attribution: { url: lcpUrl, timeToFirstByte: 100, resourceLoadDelay: 10, resourceLoadDuration: 300, elementRenderDelay: 5 } } }
      : {},
  }],
});
// NetReq records as the recorder produced them before #240: no timing,
// protocol, priority, Early Hints or Server-Timing.
const oldShapeReqs = (): NetReq[] => [
  { url: "http://x.test/", type: "Document", startMono: 0, startEpochMs: T + 1, endEpochMs: T + 120, encoded: 4096, mimeType: "text/html", initiator: { type: "other" } },
  { url: "http://x.test/hero.jpg", type: "Image", startMono: 0.13, startEpochMs: T + 130, endEpochMs: T + 420, encoded: 80_000, mimeType: "image/jpeg", initiator: { type: "parser", frame: "/:3" } },
  { url: "http://cdn.y.test/a.js", type: "Script", startMono: 0.14, startEpochMs: T + 140, endEpochMs: T + 260, encoded: 2048, fromCache: true },
  { url: "http://x.test/api", type: "Fetch", startMono: 0.2, startEpochMs: T + 200, failedEpochMs: T + 300 },
];

describe("a report with no request detail (pre-#240 shape)", () => {
  it("serializes exactly as before", () => {
    const report = buildReport("t", "http://x.test/", entriesWithLcp("http://x.test/hero.jpg"), [rawSpan], oldShapeReqs());
    expect(JSON.stringify(report, null, 1)).toMatchInlineSnapshot(`
      "{
       "title": "t",
       "url": "http://x.test/",
       "vitals": {
        "LCP": {
         "value": 900,
         "rating": "good",
         "attribution": {
          "url": "http://x.test/hero.jpg",
          "timeToFirstByte": 100,
          "resourceLoadDelay": 10,
          "resourceLoadDuration": 300,
          "elementRenderDelay": 5
         }
        }
       },
       "spans": [
        {
         "name": "load",
         "durationMs": 500,
         "capped": false,
         "network": {
          "requestCount": 4,
          "encodedKB": 84.1,
          "busyMs": 409,
          "waves": 2,
          "thirdParty": {
           "requestCount": 1,
           "encodedKB": 2,
           "busyMs": 120,
           "byDomain": [
            {
             "domain": "y.test",
             "requestCount": 1,
             "encodedKB": 2,
             "busyMs": 120
            }
           ]
          },
          "byInitiator": [
           {
            "frame": "/:3",
            "type": "parser",
            "requestCount": 1,
            "encodedKB": 78.1
           },
           {
            "frame": "(other)",
            "type": "other",
            "requestCount": 1,
            "encodedKB": 4
           }
          ],
          "settledMs": 420,
          "requests": [
           {
            "url": "http://x.test/hero.jpg",
            "type": "Image",
            "startOffsetMs": 130,
            "durationMs": 290,
            "kb": 78.1,
            "thirdParty": false,
            "initiator": {
             "type": "parser",
             "frame": "/:3"
            }
           },
           {
            "url": "http://cdn.y.test/a.js",
            "type": "Script",
            "startOffsetMs": 140,
            "durationMs": 120,
            "kb": 2,
            "thirdParty": true
           },
           {
            "url": "http://x.test/",
            "type": "Document",
            "startOffsetMs": 1,
            "durationMs": 119,
            "kb": 4,
            "thirdParty": false,
            "initiator": {
             "type": "other"
            }
           },
           {
            "url": "http://x.test/api",
            "type": "Fetch",
            "startOffsetMs": 200,
            "durationMs": 100,
            "kb": 0,
            "thirdParty": false,
            "failed": true
           }
          ]
         },
         "cpu": {
          "longTaskCount": 0,
          "blockingMs": 0,
          "maxLongTaskMs": 0,
          "loafCount": 0,
          "maxLoafBlockingMs": 0
         },
         "render": {
          "recalcStyleCount": 0,
          "recalcStyleMs": 0,
          "layoutCount": 0,
          "layoutMs": 0,
          "nodes": 0,
          "scriptMs": 0
         },
         "memory": {
          "jsHeapUsedMB": 0,
          "jsHeapDeltaMB": 0,
          "arrayBuffers": 0,
          "domNodes": 0,
          "jsEventListeners": 0,
          "listenersDelta": 0,
          "documentsDelta": 0
         },
         "navigations": 1,
         "traceWindowUs": [
          0,
          0
         ]
        }
       ],
       "appSpans": [],
       "network": {
        "totalRequests": 4,
        "totalEncodedKB": 84.1,
        "byType": {
         "Document": {
          "count": 1,
          "encodedKB": 4
         },
         "Image": {
          "count": 1,
          "encodedKB": 78.1
         },
         "Script": {
          "count": 1,
          "encodedKB": 2
         },
         "Fetch": {
          "count": 1,
          "encodedKB": 0
         }
        },
        "slowest": [
         {
          "url": "http://x.test/hero.jpg",
          "type": "Image",
          "durationMs": 290,
          "kb": 78.1
         },
         {
          "url": "http://cdn.y.test/a.js",
          "type": "Script",
          "durationMs": 120,
          "kb": 2
         },
         {
          "url": "http://x.test/",
          "type": "Document",
          "durationMs": 119,
          "kb": 4
         }
        ],
        "thirdParty": {
         "requestCount": 1,
         "encodedKB": 2,
         "busyMs": 120,
         "byDomain": [
          {
           "domain": "y.test",
           "requestCount": 1,
           "encodedKB": 2,
           "busyMs": 120
          }
         ]
        },
        "byInitiator": [
         {
          "frame": "/:3",
          "type": "parser",
          "requestCount": 1,
          "encodedKB": 78.1
         },
         {
          "frame": "(other)",
          "type": "other",
          "requestCount": 1,
          "encodedKB": 4
         }
        ],
        "fromCacheCount": 1
       }
      }"
    `);
  });

  it("prints the same summary as before", () => {
    const report = buildReport("t", "http://x.test/", entriesWithLcp("http://x.test/hero.jpg"), [rawSpan], oldShapeReqs());
    expect(summaryOf(report)).toMatchInlineSnapshot(`
      "
      [perf] t
        vitals LCP=900 (good)  INP=n/a  CLS=n/a  TTFB=n/a
          lcp ttfb=100 / load-delay=10 / load=300 / render-delay=5ms

        ▸ load  500ms
            net    busy=409ms  4reqs  2waves  84.1KB
            3p     1reqs  2KB  busy=120ms  [y.test 2KB]
            ↳ from /:3 (1)  (other) (1)
            cpu    block=0ms  longtasks=0  maxTask=0ms  loaf=0/0ms
            render style=0/0ms  layout=0/0ms  nodes=0  script=0ms
            mem    heap=0MB (+0MB)  arraybufs=0  listeners=0 (+0)  docs=+0  domNodes=0  (pre-GC; set PERF_MEM=1 for retained-only deltas)
        total network 4 reqs / 84.1KB  (1 from cache)
          third-party 1 reqs / 2KB (2% of bytes) across 1 domains"
    `);
  });
});

describe("buildReport's networkFindings", () => {
  it("carries the findings of the run's requests, matched against the LCP attribution url", () => {
    const reqs = oldShapeReqs();
    reqs[1] = { ...reqs[1]!, initialPriority: "Low", priority: "High" };
    const report = buildReport("t", "http://x.test/", entriesWithLcp("http://x.test/hero.jpg"), [rawSpan], reqs);
    expect(report.networkFindings).toEqual({
      lcpLowPriority: { url: "http://x.test/hero.jpg", initialPriority: "Low", finalPriority: "High" },
    });
  });

  it("names the span a server-time entry's request started in", () => {
    const reqs = oldShapeReqs();
    reqs[3] = { ...reqs[3]!, serverTiming: [{ name: "db", durationMs: 40 }] };
    const report = buildReport("t", "http://x.test/", entriesWithLcp("http://x.test/hero.jpg"), [rawSpan], reqs);
    expect(report.networkFindings?.serverTime).toEqual([
      { url: "http://x.test/api", span: "load", durationMs: 100, serverTiming: [{ name: "db", durationMs: 40 }] },
    ]);
  });

  it("is absent when nothing was found", () => {
    const report = buildReport("t", "http://x.test/", entriesWithLcp("http://x.test/hero.jpg"), [rawSpan], oldShapeReqs());
    expect(report).not.toHaveProperty("networkFindings");
  });
});

describe("buildReport's networkAudit", () => {
  it("audits the responses of the run, with the request findings as advice", () => {
    const reqs = oldShapeReqs();
    reqs[0] = { ...reqs[0]!, status: 200, protocol: "http/1.1", contentEncoding: "gzip" };
    reqs[1] = { ...reqs[1]!, status: 200, protocol: "http/1.1", initialPriority: "Low", priority: "Low" };
    const report = buildReport("t", "http://x.test/", entriesWithLcp("http://x.test/hero.jpg"), [rawSpan], reqs);
    expect(report.networkAudit?.origins.map((o) => [o.origin, o.requestCount])).toEqual([["http://x.test", 2]]);
    expect(report.networkAudit?.advice.map((a) => a.kind).sort()).toEqual(["cache-policy", "lcp-priority"]);
  });

  it("is absent when no response was recorded", () => {
    const report = buildReport("t", "http://x.test/", entriesWithLcp("http://x.test/hero.jpg"), [rawSpan], oldShapeReqs());
    expect(report).not.toHaveProperty("networkAudit");
  });
});

describe("logSummary's network advice", () => {
  const advice = (kind: NetworkAdviceKind, ms: number, kb: number) => ({
    kind, origin: "https://cdn.test", requestCount: 2, ms, kb, urls: ["https://cdn.test/a.js", "https://cdn.test/b.js"],
  });

  it("prints the advice the request findings do not already print", () => {
    const out = printed([], {
      networkAudit: {
        origins: [],
        advice: [advice("server-wait", 1400, 0), advice("preconnect", 180, 12), advice("compression", 0, 64.5), advice("http2", 300, 0), advice("lcp-priority", 0, 80)],
      },
    });
    expect(out).toContain("  network advice");
    expect(out).toContain("    server-wait   https://cdn.test  1400ms  2 reqs  /a.js");
    expect(out).toContain("    preconnect    https://cdn.test  180ms 12KB  2 reqs  /a.js");
    expect(out).toContain("    compression   https://cdn.test  64.5KB  2 reqs  /a.js");
    expect(out).not.toContain("http2");
    expect(out).not.toContain("lcp-priority");
  });

  it("prints nothing without advice", () => {
    expect(printed([], { networkAudit: { origins: [], advice: [] } })).not.toContain("network advice");
  });
});

describe("logSummary's request findings", () => {
  it("prints each finding", () => {
    const out = printed([], {
      networkFindings: {
        lcpLowPriority: { url: "http://a.test/hero.jpg", initialPriority: "Low", finalPriority: "High" },
        connectionQueued: [{ url: "http://a.test/q", span: "load", origin: "http://a.test", protocol: "http/1.1", queueMs: 300, inFlight: 6 }],
        serverTime: [{ url: "http://a.test/api", span: "click submit", durationMs: 500, waitMs: 180, serverTiming: [{ name: "db", durationMs: 120, description: "query" }, { name: "render", durationMs: 30 }, { name: "edge" }] }],
      },
    });
    expect(out).toContain("  request findings");
    expect(out).toContain("    lcp image requested at Low priority (raised to High)  /hero.jpg");
    expect(out).toContain("    queued 300ms on http/1.1 behind 6 in-flight requests to http://a.test  /q  in load");
    expect(out).toContain("    server-timing /api 500ms total, wait 180ms  db=120ms (query), render=30ms, edge  in click submit");
  });

  it("says lowered when the priority went down", () => {
    const out = printed([], { networkFindings: { lcpLowPriority: { url: "http://a.test/hero.jpg", initialPriority: "Low", finalPriority: "VeryLow" } } });
    expect(out).toContain("lcp image requested at Low priority (lowered to VeryLow)  /hero.jpg");
  });

  it("does not say raised when the priority never changed", () => {
    const out = printed([], { networkFindings: { lcpLowPriority: { url: "http://a.test/hero.jpg", initialPriority: "Medium", finalPriority: "Medium" } } });
    expect(out).toContain("lcp image requested at Medium priority  /hero.jpg");
  });

  it("notes when the LCP image came from cache this run", () => {
    const out = printed([], { networkFindings: { lcpLowPriority: { url: "http://a.test/hero.jpg", initialPriority: "Low", finalPriority: "Low", fromCache: true } } });
    expect(out).toContain("lcp image requested at Low priority (served from cache this run)  /hero.jpg");
  });

  it("prints unfinished for a server-time entry with no duration", () => {
    const out = printed([], { networkFindings: { serverTime: [{ url: "http://a.test/api", waitMs: 180, serverTiming: [{ name: "db", durationMs: 120 }] }] } });
    expect(out).toContain("    server-timing /api unfinished, wait 180ms  db=120ms");
  });

  it("prints nothing without findings", () => {
    expect(printed([])).not.toContain("request findings");
  });
});

describe("logSummary's live heap", () => {
  it("prints the sampled live heap and its top allocators", () => {
    const report = buildReport("t", "http://x.test/", entriesWithLcp("http://x.test/hero.jpg"), [rawSpan], oldShapeReqs());
    report.heapProfile = {
      samplingIntervalBytes: 32768,
      totalKB: 640,
      top: [
        { function: "leaky", url: "http://x.test/app.js", line: 3, column: 7, selfKB: 512 },
        { function: "(V8 API)", url: "", line: 0, column: 0, selfKB: 128 },
      ],
    };
    const out = summaryOf(report);
    expect(out).toContain("  live heap at end (sampled every 32KB, after GC) 640KB");
    expect(out).toContain("    512KB  leaky  /app.js:3:7");
    expect(out).toContain("    128KB  (V8 API)\n");
  });
});

describe("logSummary's compositing", () => {
  it("prints non-composited animations and the layer count", () => {
    const report = buildReport("t", "http://x.test/", entriesWithLcp("http://x.test/hero.jpg"), [rawSpan], oldShapeReqs());
    report.compositing = {
      nonCompositedAnimations: [{ name: "slideLeft", node: "DIV id='A'", unsupportedProperties: ["left"], reasons: ["UnsupportedCSSProperty"] }],
      nonCompositedCount: 23,
      layers: { count: 35, reasons: [{ reason: "WillChangeTransform", count: 30 }, { reason: "Viewport", count: 1 }] },
    };
    const out = summaryOf(report);
    expect(out).toContain("  compositing");
    expect(out).toContain("    non-composited animation slideLeft on DIV id='A': left (UnsupportedCSSProperty)");
    expect(out).toContain("    (+22 more non-composited animations)");
    expect(out).toContain("    layers 35: WillChangeTransform 30, Viewport 1");
  });
});

describe("buildReport's navigation", () => {
  const NO = -1;
  const navTiming = { requestTime: 0.003, proxyStart: NO, proxyEnd: NO, dnsStart: 1, dnsEnd: 11, connectStart: 11, connectEnd: 41, sslStart: 21, sslEnd: 41, sendStart: 41.5, sendEnd: 42, receiveHeadersStart: 92, receiveHeadersEnd: 93 };
  const navReqs = (over: Partial<NetReq> = {}): NetReq[] => {
    const reqs = oldShapeReqs();
    reqs[0] = { ...reqs[0]!, mainFrame: true, loaderId: "L1", timing: navTiming, ...over };
    return reqs;
  };
  const withNav = (entries: AccumulatedEntries, navigationType: string): AccumulatedEntries => ({
    ...entries,
    documents: entries.documents.map((d) => ({ ...d, navigationType })),
  });

  it("gives a single-document run a top-level navigation and changes nothing else", () => {
    // the same requests and document without the main-frame mark and navigation type
    const plain = navReqs({ redirectCount: 1, redirectMs: 30, mainFrame: undefined, loaderId: undefined });
    const before = buildReport("t", "http://x.test/", entriesWithLcp("http://x.test/hero.jpg"), [rawSpan], plain);
    const report = buildReport("t", "http://x.test/", withNav(entriesWithLcp("http://x.test/hero.jpg"), "navigate"), [rawSpan], navReqs({ redirectCount: 1, redirectMs: 30 }));
    expect(report.navigation).toEqual({ type: "navigate", redirectCount: 1, redirectMs: 30, queueMs: 4, dnsMs: 10, connectMs: 10, tlsMs: 20, waitMs: 50 });
    expect(before).not.toHaveProperty("navigation");
    const { navigation: _n, ...rest } = report;
    void _n;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(before));
  });

  it("puts each document's navigation on it when there is more than one", () => {
    const entries = entriesWithLcp("http://x.test/hero.jpg");
    const two: AccumulatedEntries = {
      ...entries,
      documents: [
        { url: "http://x.test/a", timeOrigin: T - 1000, vitals: {}, navigationType: "navigate" },
        { ...entries.documents[0]!, navigationType: "back_forward" },
      ],
    };
    const report = buildReport("t", "http://x.test/", two, [rawSpan], navReqs({ bfcacheNotUsed: [{ reason: "UnloadHandlerExistsInMainFrame", type: "PageSupportNeeded" }] }));
    expect(report).not.toHaveProperty("navigation");
    expect(report.documents?.map((d) => d.navigation?.type)).toEqual(["navigate", "back_forward"]);
    expect(report.documents?.[1]?.navigation?.bfcache).toEqual([{ reason: "UnloadHandlerExistsInMainFrame", type: "PageSupportNeeded" }]);
  });

  it("prints the breakdown and a bfcache line on a miss", () => {
    const out = summaryOf(buildReport("t", "http://x.test/", withNav(entriesWithLcp("http://x.test/hero.jpg"), "back_forward"), [rawSpan], navReqs({
      redirectCount: 1, redirectMs: 30,
      bfcacheNotUsed: [{ reason: "UnloadHandlerExistsInMainFrame", type: "PageSupportNeeded" }, { reason: "MainResourceHasCacheControlNoStore", type: "PageSupportNeeded" }],
    })));
    expect(out).toContain("    nav    back_forward  redirect 1 (30ms) / queue 4 / dns 10 / connect 10 / tls 20 / server 50ms");
    expect(out).toContain("    bfcache not restored: UnloadHandlerExistsInMainFrame, MainResourceHasCacheControlNoStore");
  });

  it("says when the bfcache was disabled by the launch", () => {
    const out = summaryOf(buildReport("t", "http://x.test/", withNav(entriesWithLcp("http://x.test/hero.jpg"), "back_forward"), [rawSpan], navReqs({
      bfcacheNotUsed: [{ reason: "BackForwardCacheDisabledByCommandLine", type: "Circumstantial" }],
    })));
    expect(out).toContain("    bfcache disabled (launched with --disable-back-forward-cache)");
  });

  it("prints a prerender activation without a breakdown", () => {
    const entries = entriesWithLcp("http://x.test/hero.jpg");
    const pre: AccumulatedEntries = { ...entries, documents: [{ ...entries.documents[0]!, navigationType: "navigate", activationStart: 412.3 }] };
    const out = summaryOf(buildReport("t", "http://x.test/", pre, [rawSpan], navReqs()));
    expect(out).toContain("    nav    navigate  prerendered, activated at 412.3ms");
    expect(out).not.toContain("server 50ms");
  });
});

describe("logSummary's waterfall chain", () => {
  const withWaterfall = (waterfall: unknown): SpanReport => {
    const s = spanWith();
    return { ...s, network: { ...s.network, waterfall } } as unknown as SpanReport;
  };
  const path = [
    { url: "http://x/", type: "Document", startOffsetMs: 10, durationMs: 1 },
    { url: "http://x/api/a", type: "Fetch", startOffsetMs: 14, durationMs: 83, edge: "script", gapMs: 3, site: "load  /:2" },
    { url: "http://x/api/b", type: "Fetch", startOffsetMs: 97, durationMs: 83, edge: "await", gapMs: 0, site: "load  /:2" },
  ];

  it("prints the critical path and the advice under the step", () => {
    const out = printed([
      withWaterfall({
        criticalMs: 170,
        depth: 3,
        path,
        advice: [{ kind: "parallelize", urls: ["http://x/api/a", "http://x/api/b"], site: "load  /:2", estimatedMs: 83 }],
      }),
    ]);
    expect(out).toContain("      ↳ chain  depth=3  critical=170ms");
    expect(out).toContain("          -       /  10→11ms");
    expect(out).toContain("          await   /api/b  97→180ms  load  /:2");
    expect(out).toContain("        ⇢ parallelize  −83ms (est.)  2 reqs  load  /:2");
  });

  it("prints no chain when there is nothing to propose", () => {
    expect(printed([withWaterfall({ criticalMs: 170, depth: 3, path, advice: [] })])).not.toContain("↳ chain");
  });
});
