import { describe, expect, it } from "vitest";
import type { CDPSession } from "playwright";
import { NetworkRecorder, PAGE_SCOPE, readLayers, startAnimationTrace, startNetworkCapture } from "./capture";
import { buildSpanNetwork } from "./analyze/network";

// Network events of one page arrive from several CDP targets: the page's own
// session and each out-of-process iframe's (./targets). NetworkRecorder merges
// them into one request list, scoped per target.

const WALL0 = 1_700_000_000; // epoch s at monotonic 100 s
const sent = (
  requestId: string,
  url: string,
  atMs: number,
  type = "Script",
) => ({
  requestId,
  request: { url },
  type,
  timestamp: 100 + atMs / 1000,
  wallTime: WALL0 + atMs / 1000,
});
const finished = (requestId: string, atMs: number, bytes: number) => ({
  requestId,
  timestamp: 100 + atMs / 1000,
  encodedDataLength: bytes,
});
const at = (ms: number) => WALL0 * 1000 + ms;

// Recorded shapes (Chromium, devtools-protocol Network.ResourceTiming): every
// field but requestTime is ms relative to requestTime; -1 = not applicable.
const NO = -1;
const timing = (over: Record<string, number> = {}) => ({
  requestTime: 100.01, proxyStart: NO, proxyEnd: NO,
  dnsStart: 0.5, dnsEnd: 2, connectStart: 2, connectEnd: 10, sslStart: 4, sslEnd: 10,
  workerStart: NO, workerReady: NO, workerFetchStart: NO, workerRespondWithSettled: NO,
  sendStart: 10.2, sendEnd: 10.4, pushStart: 0, pushEnd: 0,
  receiveHeadersStart: 50.1, receiveHeadersEnd: 50.6,
  ...over,
});
const received = (requestId: string, response: Record<string, unknown>) => ({
  requestId,
  type: "Image",
  timestamp: 100.06,
  response: { url: "http://a.test/i.png", status: 200, mimeType: "image/png", connectionReused: false, protocol: "http/1.1", headers: {}, ...response },
});
const withPriority = <E extends { request: { url: string } }>(ev: E, initialPriority: string) => ({
  ...ev,
  request: { ...ev.request, initialPriority },
});
/** the one span-detail entry the recorder's requests produce over [0, 100) ms */
const detailOf = (r: NetworkRecorder, url = "http://a.test/i.png") =>
  buildSpanNetwork({ startEpochMs: at(0), endEpochMs: at(100) }, r.requests(), "a.test").requests.find((q) => q.url === url)!;

describe("NetworkRecorder", () => {
  it("keeps the same requestId from two targets as two requests", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent("1000.2", "http://a.test/app.js", 0));
    r.handle("CHILD", "Network.requestWillBeSent", sent("1000.2", "http://b.test/widget.js", 5));
    r.handle("CHILD", "Network.loadingFinished", finished("1000.2", 50, 4096));
    r.handle(PAGE_SCOPE, "Network.loadingFinished", finished("1000.2", 30, 1024));
    const reqs = r.requests();
    expect(reqs.map((q) => [q.url, q.encoded])).toEqual([
      ["http://a.test/app.js", 1024],
      ["http://b.test/widget.js", 4096],
    ]);
    expect(reqs[1]!.endEpochMs).toBeCloseTo(at(50), 3);
  });

  it("completes an OOPIF's document request from the child's target", () => {
    // The parent sends the navigation; the iframe's process receives the body.
    const r = new NetworkRecorder();
    const NAV = "5EAA5556E13D22A40F3C79CB0C86E2F3";
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent(NAV, "http://b.test/frame", 0, "Document"));
    r.handle(PAGE_SCOPE, "Network.responseReceived", { requestId: NAV, type: "Document" });
    r.handle("CHILD", "Network.loadingFinished", finished(NAV, 20, 300));
    r.handle("CHILD", "Network.requestWillBeSent", sent("1050.2", "http://b.test/a.js", 21));
    r.handle("CHILD", "Network.loadingFinished", finished("1050.2", 40, 100_000));
    const reqs = r.requests();
    expect(reqs).toHaveLength(2);
    expect(reqs[0]).toMatchObject({ url: "http://b.test/frame", encoded: 300, type: "Document" });
    expect(reqs[0]!.endEpochMs).toBeCloseTo(at(20), 3);
    expect(reqs[1]).toMatchObject({ url: "http://b.test/a.js", encoded: 100_000 });
  });

  it("does not complete another target's subresource with a colliding id", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent("7.1", "http://a.test/x.js", 0));
    // an event for a request the child never announced (attached late)
    r.handle("CHILD", "Network.loadingFinished", finished("7.1", 10, 999));
    r.handle("CHILD", "Network.loadingFailed", { requestId: "7.1", timestamp: 100.01 });
    r.handle("CHILD", "Network.requestServedFromCache", { requestId: "7.1" });
    const [q] = r.requests();
    expect(q!.encoded).toBeUndefined();
    expect(q!.endEpochMs).toBeUndefined();
    expect(q!.failedEpochMs).toBeUndefined();
    expect(q!.fromCache).toBeUndefined();
  });

  it("scopes failures and cache hits to their target", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent("1", "http://a.test/p", 0));
    r.handle("C", "Network.requestWillBeSent", sent("1", "http://b.test/c", 0));
    r.handle("C", "Network.loadingFailed", { requestId: "1", timestamp: 100.03 });
    r.handle(PAGE_SCOPE, "Network.requestServedFromCache", { requestId: "1" });
    const [p, c] = r.requests();
    expect(p!.fromCache).toBe(true);
    expect(p!.failedEpochMs).toBeUndefined();
    expect(c!.fromCache).toBeUndefined();
    expect(c!.failedEpochMs).toBeCloseTo(at(30), 3);
  });

  it("keeps a redirect chain as one request (its last hop)", () => {
    const r = new NetworkRecorder();
    r.handle("C", "Network.requestWillBeSent", sent("9", "http://b.test/old", 0));
    r.handle("C", "Network.requestWillBeSent", sent("9", "http://b.test/new", 5));
    r.handle("C", "Network.loadingFinished", finished("9", 9, 10));
    expect(r.requests().map((q) => q.url)).toEqual(["http://b.test/new"]);
  });

  it("ignores events it does not read", () => {
    const r = new NetworkRecorder();
    r.handle("C", "Network.dataReceived", { requestId: "1", dataLength: 5 });
    r.handle("C", "Page.frameNavigated", {});
    expect(r.requests()).toEqual([]);
  });

  it("attributes child-target requests to the span they started in", () => {
    const r = new NetworkRecorder();
    const NAV = "AF187F9BA9A884AD1037EFF66F614AF4";
    // span A: the page loads and creates a cross-site iframe
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent("1.1", "http://a.test/", 0, "Document"));
    r.handle(PAGE_SCOPE, "Network.loadingFinished", finished("1.1", 10, 2048));
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent(NAV, "http://b.test/embed", 20, "Document"));
    r.handle("OOPIF", "Network.loadingFinished", finished(NAV, 30, 1024));
    r.handle("OOPIF", "Network.requestWillBeSent", sent("2.1", "http://b.test/player.js", 40));
    r.handle("OOPIF", "Network.loadingFinished", finished("2.1", 400, 150 * 1024));
    // started in span A, still running at report time
    r.handle("OOPIF", "Network.requestWillBeSent", sent("2.2", "http://b.test/poster.png", 60, "Image"));
    // span B: the iframe polls
    r.handle("OOPIF", "Network.requestWillBeSent", sent("2.3", "http://b.test/poll", 600, "Fetch"));
    r.handle("OOPIF", "Network.loadingFinished", finished("2.3", 650, 1024));

    const reqs = r.requests();
    const a = buildSpanNetwork({ startEpochMs: at(0), endEpochMs: at(100) }, reqs, "a.test");
    expect(a.requestCount).toBe(4);
    expect(a.encodedKB).toBe(2 + 1 + 150);
    expect(a.thirdParty.requestCount).toBe(3);
    expect(a.thirdParty.encodedKB).toBe(151);
    expect(a.thirdParty.byDomain.map((d) => d.domain)).toEqual(["b.test"]);
    // settled at the player's end; the poster is still in flight
    expect(a.settledMs).toBe(400);
    expect(a.settledUnfinished).toBe(true);
    expect(a.requests.find((q) => q.url.endsWith("poster.png"))?.unfinished).toBe(true);

    const b = buildSpanNetwork({ startEpochMs: at(550), endEpochMs: at(700) }, reqs, "a.test");
    expect(b.requestCount).toBe(1);
    expect(b.encodedKB).toBe(1);
    expect(b.settledMs).toBe(100);
    expect(b.settledUnfinished).toBeUndefined();
  });
});

describe("NetworkRecorder: per-request detail", () => {
  it("derives every phase of a fresh TLS connection, with protocol and priority", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", withPriority(sent("1", "http://a.test/i.png", 0, "Image"), "Low"));
    r.handle(PAGE_SCOPE, "Network.responseReceived", received("1", { timing: timing() }));
    r.handle(PAGE_SCOPE, "Network.loadingFinished", finished("1", 80, 1000));
    const d = detailOf(r);
    // queue = (requestTime - start) 10 ms + dnsStart 0.5; connect = sslStart - connectStart;
    // wait = receiveHeadersStart - sendEnd; download = end - (start + 10 + receiveHeadersEnd)
    expect(d.timing).toEqual({ queueMs: 10.5, dnsMs: 1.5, connectMs: 2, tlsMs: 6, sendMs: 0.2, waitMs: 39.7, downloadMs: 19.4 });
    expect(d.protocol).toBe("http/1.1");
    expect(d.priority).toEqual({ initial: "Low", final: "Low" });
    expect(d).not.toHaveProperty("earlyHints");
    expect(d).not.toHaveProperty("serverTiming");
  });

  it("omits DNS / connect / TLS on a reused connection", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent("1", "http://a.test/i.png", 0, "Image"));
    r.handle(PAGE_SCOPE, "Network.responseReceived", received("1", {
      connectionReused: true,
      timing: timing({ dnsStart: NO, dnsEnd: NO, connectStart: NO, connectEnd: NO, sslStart: NO, sslEnd: NO, sendStart: 0.3, sendEnd: 0.4, receiveHeadersStart: 20.4, receiveHeadersEnd: 20.9 }),
    }));
    r.handle(PAGE_SCOPE, "Network.loadingFinished", finished("1", 80, 1000));
    expect(detailOf(r).timing).toEqual({ queueMs: 10.3, sendMs: 0.1, waitMs: 20, downloadMs: 49.1 });
  });

  it("counts proxy resolution and the wait after it as queue (no proxy phase), up to DNS / connect / send", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent("1", "http://a.test/i.png", 0, "Image"));
    r.handle(PAGE_SCOPE, "Network.responseReceived", received("1", {
      connectionReused: true,
      timing: timing({ proxyStart: 0.1, proxyEnd: 2, dnsStart: NO, dnsEnd: NO, connectStart: NO, connectEnd: NO, sslStart: NO, sslEnd: NO, sendStart: 300, sendEnd: 300.1, receiveHeadersStart: 320.1, receiveHeadersEnd: 320.5 }),
    }));
    r.handle(PAGE_SCOPE, "Network.loadingFinished", finished("1", 400, 1000));
    // queue = (requestTime - start) 10 ms + sendStart 300
    expect(detailOf(r).timing?.queueMs).toBe(310);
  });

  it("omits connect when TLS starts with the connection (as reported for QUIC), keeping the handshake in TLS", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent("1", "http://a.test/i.png", 0, "Image"));
    r.handle(PAGE_SCOPE, "Network.responseReceived", received("1", {
      protocol: "h3",
      timing: timing({ dnsStart: NO, dnsEnd: NO, connectStart: 2, sslStart: 2, sslEnd: 10, connectEnd: 10, sendStart: 10.1, sendEnd: 10.2, receiveHeadersStart: 30, receiveHeadersEnd: 30.5 }),
    }));
    r.handle(PAGE_SCOPE, "Network.loadingFinished", finished("1", 80, 1000));
    const t = detailOf(r).timing;
    expect(t).not.toHaveProperty("connectMs");
    expect(t?.tlsMs).toBe(8);
  });

  it("omits a phase whose CDP timing is -1 on a fresh connection (cached DNS, plain HTTP)", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent("1", "http://a.test/i.png", 0, "Image"));
    r.handle(PAGE_SCOPE, "Network.responseReceived", received("1", {
      timing: timing({ dnsStart: NO, dnsEnd: NO, sslStart: NO, sslEnd: NO, connectStart: 0.2, connectEnd: 1.2, sendStart: 1.3, sendEnd: 1.4, receiveHeadersStart: 30, receiveHeadersEnd: 30.5 }),
    }));
    r.handle(PAGE_SCOPE, "Network.loadingFinished", finished("1", 80, 1000));
    expect(detailOf(r).timing).toEqual({ queueMs: 10.2, connectMs: 1, sendMs: 0.1, waitMs: 28.6, downloadMs: 39.5 });
  });

  it("omits the network phases of a cache hit, and all timing for a memory-cache hit", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent("1", "http://a.test/i.png", 0, "Image"));
    r.handle(PAGE_SCOPE, "Network.responseReceived", received("1", { fromDiskCache: true, timing: timing(), headers: { "server-timing": "db;dur=12" } }));
    r.handle(PAGE_SCOPE, "Network.loadingFinished", finished("1", 80, 0));
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent("2", "http://a.test/m.png", 0, "Image"));
    r.handle(PAGE_SCOPE, "Network.requestServedFromCache", { requestId: "2" });
    // Chromium follows a memory-cache hit with responseReceived carrying the
    // ORIGINAL load's timing (requestTime before this request started).
    r.handle(PAGE_SCOPE, "Network.responseReceived", received("2", { timing: timing({ requestTime: 99.0 }), headers: { "server-timing": "db;dur=12" } }));
    r.handle(PAGE_SCOPE, "Network.loadingFinished", finished("2", 5, 0));
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent("3", "http://a.test/p.png", 0, "Image"));
    r.handle(PAGE_SCOPE, "Network.responseReceived", received("3", { fromPrefetchCache: true, timing: timing(), headers: { "server-timing": "db;dur=12" } }));
    r.handle(PAGE_SCOPE, "Network.loadingFinished", finished("3", 5, 0));
    expect(detailOf(r).timing).toEqual({ queueMs: 10.5, downloadMs: 19.4 });
    expect(detailOf(r, "http://a.test/m.png")).not.toHaveProperty("timing");
    // the cached headers describe the original load's server run
    expect(detailOf(r)).not.toHaveProperty("serverTiming");
    expect(detailOf(r, "http://a.test/m.png")).not.toHaveProperty("serverTiming");
    expect(detailOf(r, "http://a.test/p.png")).not.toHaveProperty("serverTiming");
  });

  it("keeps a service worker's Server-Timing only when the worker fetched from the network", () => {
    const r = new NetworkRecorder();
    const cases: Array<[string, string | undefined]> = [
      ["cache-storage", "cache-storage"],
      ["http-cache", "http-cache"],
      ["network", "network"],
      ["fallback-code", "fallback-code"],
      ["unknown", undefined],
    ];
    cases.forEach(([name, source], i) => {
      const id = String(i + 1);
      r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent(id, `http://a.test/${name}`, 0, "Fetch"));
      r.handle(PAGE_SCOPE, "Network.responseReceived", received(id, {
        fromServiceWorker: true,
        ...(source ? { serviceWorkerResponseSource: source } : {}),
        headers: { "server-timing": "db;dur=12" },
      }));
      r.handle(PAGE_SCOPE, "Network.loadingFinished", finished(id, 80, 100));
    });
    // replayed headers describe a server run this request did not cause
    expect(detailOf(r, "http://a.test/cache-storage")).not.toHaveProperty("serverTiming");
    expect(detailOf(r, "http://a.test/http-cache")).not.toHaveProperty("serverTiming");
    expect(detailOf(r, "http://a.test/unknown")).not.toHaveProperty("serverTiming");
    expect(detailOf(r, "http://a.test/network").serverTiming).toEqual([{ name: "db", durationMs: 12 }]);
    expect(detailOf(r, "http://a.test/fallback-code").serverTiming).toEqual([{ name: "db", durationMs: 12 }]);
  });

  it("keeps a changed priority, the Early Hints flag and Server-Timing", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", withPriority(sent("1", "http://a.test/i.png", 0, "Image"), "Low"));
    r.handle(PAGE_SCOPE, "Network.resourceChangedPriority", { requestId: "1", newPriority: "High", timestamp: 100.02 });
    r.handle(PAGE_SCOPE, "Network.responseReceivedEarlyHints", { requestId: "1", headers: { link: "</a.css>; rel=preload" } });
    r.handle(PAGE_SCOPE, "Network.responseReceived", received("1", { headers: { "server-timing": "db;dur=12" } }));
    r.handle(PAGE_SCOPE, "Network.loadingFinished", finished("1", 80, 1000));
    const d = detailOf(r);
    expect(d.priority).toEqual({ initial: "Low", final: "High" });
    expect(d.earlyHints).toBe(true);
    expect(d.serverTiming).toEqual([{ name: "db", durationMs: 12 }]);
    expect(d).not.toHaveProperty("timing");
  });

  it("keeps the first hop's URL and initial priority beside the last hop of a redirect", () => {
    const r = new NetworkRecorder();
    r.handle("C", "Network.requestWillBeSent", withPriority(sent("9", "http://a.test/old.jpg", 0, "Image"), "Low"));
    r.handle("C", "Network.requestWillBeSent", {
      ...withPriority(sent("9", "http://cdn.a.test/new.jpg", 5, "Image"), "High"),
      redirectResponse: { status: 302 },
    });
    r.handle("C", "Network.loadingFinished", finished("9", 9, 10));
    const [q] = r.requests();
    // attribution stays last-hop
    expect(q).toMatchObject({ url: "http://cdn.a.test/new.jpg", firstUrl: "http://a.test/old.jpg", initialPriority: "Low", priority: "High" });
  });

  it("counts the hops of a redirect chain and the time before its last hop", () => {
    const r = new NetworkRecorder();
    r.handle("C", "Network.requestWillBeSent", sent("9", "http://b.test/a", 0));
    r.handle("C", "Network.requestWillBeSent", { ...sent("9", "http://b.test/b", 40), redirectResponse: { status: 301 } });
    r.handle("C", "Network.requestWillBeSent", { ...sent("9", "https://b.test/c", 100), redirectResponse: { status: 302 } });
    const [q] = r.requests();
    expect(q).toMatchObject({ url: "https://b.test/c", firstUrl: "http://b.test/a", redirectCount: 2 });
    expect(q!.redirectMs).toBeCloseTo(100, 3);
  });

  it("does not count the browser's own upgrade to https (HSTS) as a redirect hop", () => {
    const r = new NetworkRecorder();
    r.handle("C", "Network.requestWillBeSent", sent("9", "http://b.test/", 0, "Document"));
    r.handle("C", "Network.requestWillBeSent", {
      ...sent("9", "https://b.test/", 1, "Document"),
      redirectResponse: { status: 307, statusText: "Internal Redirect", headers: { "Non-Authoritative-Reason": "HSTS" } },
    });
    expect(r.requests()[0]).not.toHaveProperty("redirectCount");
    r.handle("C", "Network.requestWillBeSent", { ...sent("9", "https://b.test/en/", 90, "Document"), redirectResponse: { status: 301 } });
    const [q] = r.requests();
    expect(q!.redirectCount).toBe(1);
    expect(q!.redirectMs).toBeCloseTo(89, 3);
  });

  it("keeps the status, connection and caching / compression headers of a response from this run", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent("1", "https://a.test/app.js", 0));
    r.handle(PAGE_SCOPE, "Network.responseReceived", received("1", {
      status: 200,
      connectionId: 42,
      headers: { "Content-Encoding": "GZIP", "cache-control": "No-Cache", ETag: '"x"', Expires: "0" },
    }));
    const [q] = r.requests();
    expect(q).toMatchObject({
      status: 200,
      connectionId: 42,
      contentEncoding: "gzip",
      cacheControl: "no-cache",
      cacheExpires: true,
      cacheValidator: true,
    });
  });

  it("keeps a cache hit's status but not the headers of the load it replays", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", sent("1", "https://a.test/x.css", 0, "Stylesheet"));
    r.handle(PAGE_SCOPE, "Network.responseReceived", received("1", { status: 200, fromDiskCache: true, headers: { "cache-control": "max-age=60" } }));
    const [q] = r.requests();
    expect(q!.status).toBe(200);
    expect(q).not.toHaveProperty("cacheControl");
  });

  it("does not carry a previous record's first hop without a redirectResponse", () => {
    const r = new NetworkRecorder();
    r.handle("C", "Network.requestWillBeSent", withPriority(sent("9", "http://b.test/old", 0), "Low"));
    r.handle("C", "Network.requestWillBeSent", withPriority(sent("9", "http://b.test/new", 5), "High"));
    const [q] = r.requests();
    expect(q).not.toHaveProperty("firstUrl");
    expect(q!.initialPriority).toBe("High");
  });
});

describe("startNetworkCapture", () => {
  it("listens to resourceChangedPriority and responseReceivedEarlyHints, and stops with the rest", async () => {
    const listeners = new Map<string, Set<(p: unknown) => void>>();
    const emit = (ev: string, p: unknown) => listeners.get(ev)?.forEach((fn) => fn(p));
    const client = {
      on: (ev: string, fn: (p: unknown) => void) => {
        (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)!).add(fn);
      },
      off: (ev: string, fn: (p: unknown) => void) => {
        listeners.get(ev)?.delete(fn);
      },
      send: async () => ({}),
    };
    const cap = await startNetworkCapture(client as unknown as CDPSession, { childTargets: false });
    emit("Network.requestWillBeSent", withPriority(sent("1", "http://a.test/i.png", 0, "Image"), "Low"));
    emit("Network.resourceChangedPriority", { requestId: "1", newPriority: "High", timestamp: 100.01 });
    emit("Network.responseReceivedEarlyHints", { requestId: "1", headers: {} });
    expect(cap.requests()[0]).toMatchObject({ initialPriority: "Low", priority: "High", earlyHints: true });
    await cap.stop();
    emit("Network.resourceChangedPriority", { requestId: "1", newPriority: "VeryLow", timestamp: 100.02 });
    expect(cap.requests()[0]!.priority).toBe("High");
  });
});

describe("NetworkRecorder: navigations", () => {
  const navSent = (requestId: string, url: string, atMs: number, frameId: string, loaderId = requestId) => ({
    ...sent(requestId, url, atMs, "Document"),
    frameId,
    loaderId,
  });
  const notUsed = (loaderId: string, reasons: Array<[string, string]>) => ({
    loaderId,
    frameId: "MAIN",
    notRestoredExplanations: reasons.map(([type, reason]) => ({ type, reason })),
  });

  it("marks the main frame's Document requests with their loader", () => {
    const r = new NetworkRecorder();
    r.setMainFrame("MAIN");
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", navSent("L1", "http://a.test/", 0, "MAIN"));
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", navSent("L2", "http://a.test/frame", 50, "CHILD"));
    expect(r.requests().map((q) => [q.url, q.mainFrame, q.loaderId])).toEqual([
      ["http://a.test/", true, "L1"],
      ["http://a.test/frame", undefined, undefined],
    ]);
  });

  it("never marks an OOPIF target's Document request, nor any while the main frame is unknown", () => {
    const unknown = new NetworkRecorder();
    unknown.handle(PAGE_SCOPE, "Network.requestWillBeSent", navSent("L1", "http://a.test/", 0, "MAIN"));
    expect(unknown.requests()[0]).not.toHaveProperty("mainFrame");
    const r = new NetworkRecorder();
    r.setMainFrame("MAIN");
    r.handle("child-session", "Network.requestWillBeSent", navSent("L2", "http://b.test/", 50, "MAIN"));
    expect(r.requests()[0]).not.toHaveProperty("mainFrame");
  });

  it("puts a bfcache miss on the main-frame navigation with the same loader, whichever arrives first", () => {
    const r = new NetworkRecorder();
    r.setMainFrame("MAIN");
    r.handle(PAGE_SCOPE, "Page.backForwardCacheNotUsed", notUsed("L2", [["PageSupportNeeded", "UnloadHandlerExistsInMainFrame"]]));
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", navSent("L1", "http://a.test/", 0, "MAIN"));
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", navSent("L2", "http://a.test/", 900, "MAIN"));
    r.handle(PAGE_SCOPE, "Page.backForwardCacheNotUsed", notUsed("L1", [["Circumstantial", "BackForwardCacheDisabledByCommandLine"]]));
    expect(r.requests().map((q) => q.bfcacheNotUsed)).toEqual([
      [{ reason: "BackForwardCacheDisabledByCommandLine", type: "Circumstantial" }],
      [{ reason: "UnloadHandlerExistsInMainFrame", type: "PageSupportNeeded" }],
    ]);
  });

  it("classifies main-frame navigations sent before the main frame was known", () => {
    const r = new NetworkRecorder();
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", navSent("L1", "http://a.test/", 0, "MAIN"));
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", navSent("L2", "http://a.test/frame", 10, "CHILD"));
    r.setMainFrame("MAIN");
    expect(r.requests().map((q) => [q.url, q.mainFrame, q.loaderId])).toEqual([
      ["http://a.test/", true, "L1"],
      ["http://a.test/frame", undefined, undefined],
    ]);
  });

  it("ignores a bfcache miss of a subframe", () => {
    const r = new NetworkRecorder();
    r.setMainFrame("MAIN");
    r.handle(PAGE_SCOPE, "Network.requestWillBeSent", navSent("L1", "http://a.test/", 0, "MAIN"));
    r.handle(PAGE_SCOPE, "Page.backForwardCacheNotUsed", { ...notUsed("L1", [["PageSupportNeeded", "X"]]), frameId: "CHILD" });
    expect(r.requests()[0]).not.toHaveProperty("bfcacheNotUsed");
  });
});

describe("startNetworkCapture: navigations", () => {
  it("enables Page, learns the main frame, listens for bfcache misses and stops with the rest", async () => {
    const listeners = new Map<string, Set<(p: unknown) => void>>();
    const emit = (ev: string, p: unknown) => listeners.get(ev)?.forEach((fn) => fn(p));
    const sentMethods: string[] = [];
    const client = {
      on: (ev: string, fn: (p: unknown) => void) => {
        (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)!).add(fn);
      },
      off: (ev: string, fn: (p: unknown) => void) => {
        listeners.get(ev)?.delete(fn);
      },
      send: async (method: string) => {
        sentMethods.push(method);
        return method === "Page.getFrameTree" ? { frameTree: { frame: { id: "MAIN" } } } : {};
      },
    };
    const cap = await startNetworkCapture(client as unknown as CDPSession, { childTargets: false });
    expect(sentMethods).toEqual(expect.arrayContaining(["Network.enable", "Page.enable", "Page.getFrameTree"]));
    emit("Network.requestWillBeSent", { ...sent("L1", "http://a.test/", 0, "Document"), frameId: "MAIN", loaderId: "L1" });
    emit("Page.backForwardCacheNotUsed", { loaderId: "L1", frameId: "MAIN", notRestoredExplanations: [{ type: "PageSupportNeeded", reason: "UnloadHandler" }] });
    expect(cap.requests()[0]).toMatchObject({ mainFrame: true, loaderId: "L1", bfcacheNotUsed: [{ reason: "UnloadHandler", type: "PageSupportNeeded" }] });
    await cap.stop();
    expect(listeners.get("Page.backForwardCacheNotUsed")?.size ?? 0).toBe(0);
  });

  it("keeps capturing the network when the Page domain is unavailable", async () => {
    const client = {
      on: () => {},
      off: () => {},
      send: async (method: string) => {
        if (method.startsWith("Page.")) throw new Error("Page domain not available");
        return {};
      },
    };
    const cap = await startNetworkCapture(client as unknown as CDPSession, { childTargets: false });
    expect(cap.requests()).toEqual([]);
    await cap.stop();
  });
});

/** A CDP client fake that records commands and lets a test emit events. */
function emittingClient(answer: (method: string, params?: Record<string, unknown>) => unknown = () => ({})) {
  const listeners = new Map<string, Set<(p: unknown) => void>>();
  const sent: Array<[string, Record<string, unknown> | undefined]> = [];
  const emit = (ev: string, p: unknown) => listeners.get(ev)?.forEach((fn) => fn(p));
  const client = {
    on: (ev: string, fn: (p: unknown) => void) => void (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)!).add(fn),
    once: (ev: string, fn: (p: unknown) => void) => {
      const wrap = (p: unknown) => {
        listeners.get(ev)?.delete(wrap);
        fn(p);
      };
      (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)!).add(wrap);
    },
    off: (ev: string, fn: (p: unknown) => void) => void listeners.get(ev)?.delete(fn),
    send: async (method: string, params?: Record<string, unknown>) => {
      sent.push([method, params]);
      const r = answer(method, params);
      if (r instanceof Error) throw r;
      if (method === "Tracing.end") queueMicrotask(() => emit("Tracing.tracingComplete", {}));
      return r;
    },
  };
  return { client: client as unknown as CDPSession, emit, sent, listeners };
}

describe("startAnimationTrace", () => {
  it("traces blink.animations only and keeps its Animation events", async () => {
    const { client, emit, sent } = emittingClient();
    const stop = (await startAnimationTrace(client))!;
    expect(sent[0]).toEqual(["Tracing.start", { transferMode: "ReportEvents", categories: "blink.animations" }]);
    emit("Tracing.dataCollected", { value: [{ name: "Animation", ph: "b", ts: 1 }, { name: "Other", ph: "X", ts: 2 }] });
    expect((await stop()).map((e) => e.name)).toEqual(["Animation"]);
  });

  it("gives up when the browser is already tracing", async () => {
    const { client } = emittingClient((m) => (m === "Tracing.start" ? new Error("Tracing has already been started") : {}));
    expect(await startAnimationTrace(client)).toBeUndefined();
  });
});

describe("readLayers", () => {
  it("forces a frame, counts the layer tree it reports and why up to 200 layers exist, then turns the domain off", async () => {
    const reasonsOf: Record<string, string[]> = { L1: ["Viewport"], L2: ["WillChangeTransform"], L3: ["WillChangeTransform"] };
    let emitTree: () => void = () => {};
    const { client, emit, sent, listeners } = emittingClient((m, p) => {
      if (m === "Page.captureScreenshot") queueMicrotask(() => emitTree());
      return m === "LayerTree.compositingReasons" ? { compositingReasonIds: reasonsOf[p!.layerId as string] ?? [] } : {};
    });
    emitTree = () => {
      emit("LayerTree.layerTreeDidChange", {}); // no layers field: unchanged, not the answer
      emit("LayerTree.layerTreeDidChange", { layers: [{ layerId: "L1" }, { layerId: "L2" }, { layerId: "L3" }] });
    };
    expect(await readLayers(client)).toEqual({ count: 3, reasons: { Viewport: 1, WillChangeTransform: 2 } });
    expect(sent.map(([m]) => m)).toEqual(["LayerTree.enable", "Page.captureScreenshot", "LayerTree.compositingReasons", "LayerTree.compositingReasons", "LayerTree.compositingReasons", "LayerTree.disable"]);
    expect(listeners.get("LayerTree.layerTreeDidChange")?.size ?? 0).toBe(0);
  });

  it("is undefined where the LayerTree domain is unavailable", async () => {
    const { client } = emittingClient((m) => (m === "LayerTree.enable" ? new Error("no LayerTree") : {}));
    expect(await readLayers(client)).toBeUndefined();
  });
});

describe("startNetworkCapture: answers' values", () => {
  const fakeClient = (bodies: Record<string, string>) => {
    const listeners = new Map<string, Set<(p: unknown) => void>>();
    const asked: string[] = [];
    return {
      asked,
      emit: (ev: string, p: unknown) => listeners.get(ev)?.forEach((fn) => fn(p)),
      on: (ev: string, fn: (p: unknown) => void) => {
        (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)!).add(fn);
      },
      off: (ev: string, fn: (p: unknown) => void) => {
        listeners.get(ev)?.delete(fn);
      },
      send: async (method: string, params?: { requestId?: string }) => {
        if (method !== "Network.getResponseBody") return {};
        asked.push(params!.requestId!);
        return { body: bodies[params!.requestId!] ?? "", base64Encoded: false };
      },
    };
  };
  const answer = (id: string, url: string, mimeType: string) => ({
    ...received(id, { url, mimeType }),
    type: "Fetch",
  });

  it("keeps the hashes of a small JSON fetch answer's values, not the values", async () => {
    const client = fakeClient({ "1": JSON.stringify({ tenant: "acme", n: 42 }) });
    const cap = await startNetworkCapture(client as unknown as CDPSession, { childTargets: false });
    client.emit("Network.requestWillBeSent", sent("1", "http://a.test/api/config", 0, "Fetch"));
    client.emit("Network.responseReceived", answer("1", "http://a.test/api/config", "application/json"));
    client.emit("Network.loadingFinished", finished("1", 50, 200));
    await cap.settled();
    const r = cap.requests()[0]!;
    expect(r.responseValueHashes).toHaveLength(2);
    expect(JSON.stringify(r)).not.toContain("acme");
  });

  it("does not read images, big answers or non-fetch requests", async () => {
    const client = fakeClient({});
    const cap = await startNetworkCapture(client as unknown as CDPSession, { childTargets: false });
    client.emit("Network.requestWillBeSent", sent("1", "http://a.test/i.png", 0, "Fetch"));
    client.emit("Network.responseReceived", answer("1", "http://a.test/i.png", "image/png"));
    client.emit("Network.loadingFinished", finished("1", 50, 200));
    client.emit("Network.requestWillBeSent", sent("2", "http://a.test/api/big", 0, "Fetch"));
    client.emit("Network.responseReceived", answer("2", "http://a.test/api/big", "application/json"));
    client.emit("Network.loadingFinished", finished("2", 50, 10_000_000));
    client.emit("Network.requestWillBeSent", sent("3", "http://a.test/app.js", 0, "Script"));
    client.emit("Network.responseReceived", { ...answer("3", "http://a.test/app.js", "application/json"), type: "Script" });
    client.emit("Network.loadingFinished", finished("3", 50, 200));
    await cap.settled();
    expect(client.asked).toEqual([]);
  });

  it("reads nothing with responseValues off", async () => {
    const client = fakeClient({ "1": "{}" });
    const cap = await startNetworkCapture(client as unknown as CDPSession, { childTargets: false, responseValues: false });
    client.emit("Network.requestWillBeSent", sent("1", "http://a.test/api", 0, "Fetch"));
    client.emit("Network.responseReceived", answer("1", "http://a.test/api", "application/json"));
    client.emit("Network.loadingFinished", finished("1", 50, 20));
    await cap.settled();
    expect(client.asked).toEqual([]);
  });
});
