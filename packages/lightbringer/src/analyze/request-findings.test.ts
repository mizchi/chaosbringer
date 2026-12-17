import { describe, expect, it } from "vitest";
import { NetworkRecorder, PAGE_SCOPE } from "../capture";
import type { NetReq } from "./network";
import { buildNetworkFindings, peakOverlap } from "./request-findings";

const T0 = 1_700_000_000_000;
const req = (over: Partial<NetReq> & { url: string }): NetReq => ({
  type: "Fetch",
  startMono: 0,
  startEpochMs: T0,
  endEpochMs: T0 + 500,
  ...over,
});
/** a request whose CDP timing puts `queueMs` between its start (T0+10) and its send */
const queued = (url: string, queueMs: number, protocol = "http/1.1"): NetReq =>
  req({
    url,
    protocol,
    startEpochMs: T0 + 10,
    endEpochMs: T0 + 10 + queueMs + 50,
    timing: {
      requestTime: 0, dnsStart: -1, dnsEnd: -1, connectStart: -1, connectEnd: -1, sslStart: -1, sslEnd: -1,
      sendStart: queueMs, sendEnd: queueMs + 0.1, receiveHeadersEnd: queueMs + 40,
    },
  });
/** a request held `holdMs` before CDP's requestTime (as a page.route hold is), then queued `queueMs` before its send */
const held = (url: string, holdMs: number, queueMs: number): NetReq => {
  const base = queued(url, queueMs);
  return {
    ...base,
    endEpochMs: base.endEpochMs! + holdMs,
    timing: { ...base.timing!, requestTime: holdMs / 1000 },
  };
};
/** n requests to `origin` in flight over [T0, T0+400] */
const parallel = (origin: string, n: number, protocol = "http/1.1"): NetReq[] =>
  Array.from({ length: n }, (_, i) => req({ url: `${origin}/p/${i}`, protocol, startEpochMs: T0, endEpochMs: T0 + 400 }));

describe("peakOverlap", () => {
  it("counts the most intervals running at once inside the window", () => {
    expect(peakOverlap([0, 100], [[0, 50], [10, 60], [55, 100]])).toBe(2);
    expect(peakOverlap([0, 100], [[0, 50], [50, 100]])).toBe(1); // an end before a start at the same instant
    expect(peakOverlap([0, 100], [[200, 300]])).toBe(0);
  });
});

describe("finding (a): LCP image requested below High", () => {
  const HERO = "http://a.test/hero.jpg";

  it("fires for a Low initial priority", () => {
    const f = buildNetworkFindings([req({ url: HERO, type: "Image", initialPriority: "Low", priority: "Low" })], HERO);
    expect(f?.lcpLowPriority).toEqual({ url: HERO, initialPriority: "Low", finalPriority: "Low" });
  });

  it("still fires when resourceChangedPriority later raises it Low -> High", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", { requestId: "1", request: { url: HERO, initialPriority: "Low" }, type: "Image", timestamp: 100, wallTime: 1_700_000_000 });
    r.handle(PAGE_SCOPE, "Network.resourceChangedPriority", { requestId: "1", newPriority: "High", timestamp: 100.01 });
    r.handle(PAGE_SCOPE, "Network.loadingFinished", { requestId: "1", timestamp: 100.2, encodedDataLength: 9 });
    expect(buildNetworkFindings(r.requests(), HERO)?.lcpLowPriority).toEqual({ url: HERO, initialPriority: "Low", finalPriority: "High" });
  });

  it("matches a redirected LCP image by its first-hop URL, with the first hop's priority", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", { requestId: "1", request: { url: HERO, initialPriority: "Low" }, type: "Image", timestamp: 100, wallTime: 1_700_000_000 });
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", { requestId: "1", request: { url: "http://cdn.a.test/hero.jpg", initialPriority: "High" }, type: "Image", timestamp: 100.01, wallTime: 1_700_000_000.01, redirectResponse: { status: 302 } });
    r.handle(PAGE_SCOPE, "Network.loadingFinished", { requestId: "1", timestamp: 100.2, encodedDataLength: 9 });
    expect(buildNetworkFindings(r.requests(), HERO)?.lcpLowPriority).toEqual({
      url: "http://cdn.a.test/hero.jpg",
      initialPriority: "Low",
      finalPriority: "High",
    });
  });

  it("does not fire for a High initial priority, an unmatched URL, or no LCP url", () => {
    expect(buildNetworkFindings([req({ url: HERO, type: "Image", initialPriority: "High", priority: "High" })], HERO)).toBeUndefined();
    expect(buildNetworkFindings([req({ url: HERO, type: "Image", initialPriority: "Low" })], "http://a.test/other.jpg")).toBeUndefined();
    expect(buildNetworkFindings([req({ url: HERO, type: "Image", initialPriority: "Low" })], undefined)).toBeUndefined();
  });

  it("marks a cache hit, whose priority cost nothing this run but still applies to a cold load", () => {
    const f = buildNetworkFindings([req({ url: HERO, type: "Image", initialPriority: "Low", priority: "Low", fromCache: true })], HERO);
    expect(f?.lcpLowPriority).toEqual({ url: HERO, initialPriority: "Low", finalPriority: "Low", fromCache: true });
  });

  it("matches an LCP url with a fragment (CDP's request url has none)", () => {
    const sprite = "http://a.test/sprite.svg";
    const f = buildNetworkFindings([req({ url: sprite, type: "Image", initialPriority: "Low" })], `${sprite}#hero`);
    expect(f?.lcpLowPriority?.url).toBe(sprite);
  });

  it("reads the last document's first request for the LCP url, not a later re-request", () => {
    const reqs = [
      req({ url: HERO, type: "Image", initialPriority: "High", startEpochMs: T0 - 1000 }), // an earlier document
      req({ url: HERO, type: "Image", initialPriority: "Low", startEpochMs: T0 + 100 }), // the cold LCP load
      req({ url: HERO, type: "Image", initialPriority: "High", startEpochMs: T0 + 5000, fromCache: true }), // a later re-mount
    ];
    expect(buildNetworkFindings(reqs, HERO, T0)?.lcpLowPriority).toEqual({ url: HERO, initialPriority: "Low", finalPriority: "Low" });
  });

  it("ignores an earlier document's request for the LCP url", () => {
    const reqs = [
      req({ url: HERO, type: "Image", initialPriority: "Low", startEpochMs: T0 - 1000 }),
      req({ url: HERO, type: "Image", initialPriority: "High", startEpochMs: T0 + 100 }),
    ];
    expect(buildNetworkFindings(reqs, HERO, T0)).toBeUndefined();
  });
});

describe("finding (b): queued behind HTTP/1.x's per-host connection limit", () => {
  it("fires with 6+ in-flight requests to an HTTP/1.1 origin", () => {
    const f = buildNetworkFindings([...parallel("http://a.test", 6), queued("http://a.test/q", 300)], undefined);
    expect(f?.connectionQueued).toEqual([
      { url: "http://a.test/q", origin: "http://a.test", protocol: "http/1.1", queueMs: 300, inFlight: 6 },
    ]);
  });

  it("fires when 6 others hold connections (sent right away) while the request queues", () => {
    const holding = Array.from({ length: 6 }, (_, i) =>
      req({
        url: `http://a.test/h/${i}`,
        protocol: "http/1.1",
        startEpochMs: T0,
        endEpochMs: T0 + 400,
        timing: { requestTime: 0, sendStart: 0, sendEnd: 0.1, receiveHeadersEnd: 300 },
      }),
    );
    expect(buildNetworkFindings([...holding, queued("http://a.test/q", 300)], undefined)?.connectionQueued?.[0]?.inFlight).toBe(6);
  });

  it("counts the peak, so a holder ending exactly as the queue ends still counts (a full pool frees a socket then)", () => {
    const holding = Array.from({ length: 6 }, (_, i) =>
      req({
        url: `http://a.test/h/${i}`,
        protocol: "http/1.1",
        startEpochMs: T0,
        endEpochMs: i === 0 ? T0 + 310 : T0 + 400,
        timing: { requestTime: 0, sendStart: 0, sendEnd: 0.1, receiveHeadersEnd: 300 },
      }),
    );
    expect(buildNetworkFindings([...holding, queued("http://a.test/q", 300)], undefined)?.connectionQueued?.[0]?.inFlight).toBe(6);
  });

  it("does not count others while they are queued themselves (7+ requests held together by page.route)", () => {
    const held = Array.from({ length: 8 }, (_, i) => queued(`http://a.test/held/${i}`, 300));
    expect(buildNetworkFindings(held, undefined)).toBeUndefined();
  });

  it("does not count a hold before CDP's requestTime (a page.route hold) as queueing", () => {
    const f = buildNetworkFindings([...parallel("http://a.test", 6), held("http://a.test/q", 300, 30)], undefined);
    expect(f).toBeUndefined();
  });

  it("reports only the queue after requestTime when a held request then waits for the pool", () => {
    const others = Array.from({ length: 6 }, (_, i) =>
      req({ url: `http://a.test/p/${i}`, protocol: "http/1.1", startEpochMs: T0 + 300, endEpochMs: T0 + 900 }),
    );
    const f = buildNetworkFindings([...others, held("http://a.test/q", 300, 300)], undefined);
    expect(f?.connectionQueued).toEqual([
      { url: "http://a.test/q", origin: "http://a.test", protocol: "http/1.1", queueMs: 300, inFlight: 6 },
    ]);
  });

  it("does not fire for HTTP/2 queueing", () => {
    expect(buildNetworkFindings([...parallel("http://a.test", 6, "h2"), queued("http://a.test/q", 300, "h2")], undefined)).toBeUndefined();
  });

  it("does not fire for a route-delayed continue() on HTTP/1.1 with 1-2 parallel requests", () => {
    // page.route holds the request before it is sent: CDP shows it as a long queue
    for (const n of [1, 2]) {
      expect(buildNetworkFindings([...parallel("http://a.test", n), queued("http://a.test/held", 300)], undefined)).toBeUndefined();
    }
  });

  it("does not fire for 3-5 parallel localhost requests under the limit", () => {
    for (const n of [3, 4, 5]) {
      expect(buildNetworkFindings([...parallel("http://localhost:4173", n), queued("http://localhost:4173/q", 300)], undefined)).toBeUndefined();
    }
  });

  it("skips a request with no response.timing, and does not count other origins or sequential requests", () => {
    expect(buildNetworkFindings([...parallel("http://a.test", 6), req({ url: "http://a.test/q", protocol: "http/1.1" })], undefined)).toBeUndefined();
    expect(buildNetworkFindings([...parallel("http://b.test", 6), queued("http://a.test/q", 300)], undefined)).toBeUndefined();
    const sequential = Array.from({ length: 6 }, (_, i) =>
      req({ url: `http://a.test/s/${i}`, protocol: "http/1.1", startEpochMs: T0 + 10 + i * 50, endEpochMs: T0 + 10 + i * 50 + 40 }),
    );
    expect(buildNetworkFindings([...sequential, queued("http://a.test/q", 300)], undefined)).toBeUndefined();
  });

  it("does not fire at or under the queue threshold", () => {
    expect(buildNetworkFindings([...parallel("http://a.test", 6), queued("http://a.test/q", 50)], undefined)).toBeUndefined();
  });

  it("does not fire for a cache hit, nor count cache hits as in flight", () => {
    expect(buildNetworkFindings([...parallel("http://a.test", 6), { ...queued("http://a.test/q", 300), fromCache: true }], undefined)).toBeUndefined();
    const cached = parallel("http://a.test", 6).map((q) => ({ ...q, fromCache: true }));
    expect(buildNetworkFindings([...cached, queued("http://a.test/q", 300)], undefined)).toBeUndefined();
  });

  it("ignores an opaque-origin request", () => {
    const opaque = Array.from({ length: 6 }, (_, i) =>
      req({ url: `about:blank#p${i}`, protocol: "http/1.1", startEpochMs: T0, endEpochMs: T0 + 400 }),
    );
    expect(buildNetworkFindings([...opaque, queued("about:blank#q", 200)], undefined)).toBeUndefined();
  });

  it("does not count same-origin blob: loads as in flight (they take no socket)", () => {
    const blobs = Array.from({ length: 6 }, (_, i) =>
      req({ url: `blob:http://a.test/${i}`, startEpochMs: T0, endEpochMs: T0 + 400 }),
    );
    expect(buildNetworkFindings([...blobs, queued("http://a.test/q", 300)], undefined)).toBeUndefined();
  });
});

/** a request with Server-Timing whose CDP timing puts `waitMs` between send and headers */
const withWait = (url: string, totalMs: number, waitMs: number): NetReq =>
  req({
    url,
    endEpochMs: T0 + totalMs,
    serverTiming: [{ name: "app" }],
    timing: { requestTime: 0, sendStart: 0.5, sendEnd: 1, receiveHeadersStart: 1 + waitMs, receiveHeadersEnd: 1 + waitMs },
  });

describe("findings name the span a request started in", () => {
  const spans = [
    { name: "load", startEpochMs: T0 - 100, endEpochMs: T0 + 5 },
    { name: "click", startEpochMs: T0 + 5, endEpochMs: T0 + 1000 },
  ];

  it("labels connectionQueued and serverTime entries with the first span whose window holds the start", () => {
    const f = buildNetworkFindings([...parallel("http://a.test", 6), queued("http://a.test/q", 300), withWait("http://a.test/api", 400, 300)], undefined, undefined, spans);
    expect(f?.connectionQueued?.[0]?.span).toBe("click");
    expect(f?.serverTime?.[0]?.span).toBe("load");
  });

  it("names the earlier span for a request that starts on a boundary two spans share", () => {
    const onBoundary = { ...withWait("http://a.test/edge", 400, 300), startEpochMs: T0 + 5, endEpochMs: T0 + 405 };
    expect(buildNetworkFindings([onBoundary], undefined, undefined, spans)?.serverTime?.[0]?.span).toBe("load");
  });

  it("leaves span out for a request outside every span, or with no spans given", () => {
    const outside = { ...withWait("http://a.test/late", 400, 300), startEpochMs: T0 + 5000, endEpochMs: T0 + 5400 };
    expect(buildNetworkFindings([outside], undefined, undefined, spans)?.serverTime?.[0]).not.toHaveProperty("span");
    expect(buildNetworkFindings([withWait("http://a.test/api", 400, 300)], undefined)?.serverTime?.[0]).not.toHaveProperty("span");
  });
});

describe("finding (c): server time split by Server-Timing, longest server wait first", () => {
  it("ranks by server wait, not total duration", () => {
    const slowBeacon = withWait("http://a.test/beacon", 900, 5);
    const api = withWait("http://a.test/api", 400, 300);
    expect(buildNetworkFindings([slowBeacon, api], undefined)?.serverTime?.map((s) => s.url)).toEqual([
      "http://a.test/api",
      "http://a.test/beacon",
    ]);
  });

  it("puts requests with no CDP timing after those with a wait, by total duration", () => {
    const c = req({ url: "http://a.test/c", endEpochMs: T0 + 2000, serverTiming: [{ name: "app" }] });
    const d = req({ url: "http://a.test/d", endEpochMs: T0 + 800, serverTiming: [{ name: "app" }] });
    const e = withWait("http://a.test/e", 50, 10);
    const out = buildNetworkFindings([d, c, e], undefined)?.serverTime;
    expect(out?.map((s) => s.url)).toEqual(["http://a.test/e", "http://a.test/c", "http://a.test/d"]);
    expect(out?.[1]).not.toHaveProperty("waitMs");
  });

  it("keeps a failed or unfinished request whose headers arrived, with a duration only when it ended", () => {
    const failed = { ...withWait("http://a.test/failed", 0, 50), endEpochMs: undefined, failedEpochMs: T0 + 700 };
    const running = { ...withWait("http://a.test/running", 0, 20), endEpochMs: undefined };
    const out = buildNetworkFindings([running, failed], undefined)?.serverTime;
    expect(out?.map((s) => s.url)).toEqual(["http://a.test/failed", "http://a.test/running"]);
    expect(out?.[0]).toMatchObject({ durationMs: 700, waitMs: 50 });
    expect(out?.[1]).not.toHaveProperty("durationMs");
    expect(out?.[1]?.waitMs).toBe(20);
  });

  it("breaks a server-wait tie by total duration, and keeps the 5 longest waits", () => {
    const tie = buildNetworkFindings([withWait("http://a.test/short", 300, 100), withWait("http://a.test/long", 600, 100)], undefined);
    expect(tie?.serverTime?.map((s) => s.url)).toEqual(["http://a.test/long", "http://a.test/short"]);
    const six = Array.from({ length: 6 }, (_, i) => withWait(`http://a.test/${i}`, 500, 10 + i * 10));
    const kept = buildNetworkFindings(six, undefined)?.serverTime?.map((s) => s.url);
    expect(kept).toHaveLength(5);
    expect(kept).not.toContain("http://a.test/0");
  });

  it("is produced when Server-Timing is present", () => {
    const api = req({
      url: "http://a.test/api",
      serverTiming: [{ name: "db", durationMs: 120, description: "query" }, { name: "render", durationMs: 30 }],
      timing: { requestTime: 0, sendStart: 1, sendEnd: 1.5, receiveHeadersStart: 181.5, receiveHeadersEnd: 182 },
    });
    expect(buildNetworkFindings([api, req({ url: "http://a.test/other" })], undefined)?.serverTime).toEqual([
      { url: "http://a.test/api", durationMs: 500, waitMs: 180, serverTiming: api.serverTiming },
    ]);
  });

  it("is absent when no response carried Server-Timing", () => {
    expect(buildNetworkFindings([req({ url: "http://a.test/api" })], undefined)).toBeUndefined();
  });
});
