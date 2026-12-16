import { describe, expect, it } from "vitest";
import { auditNetwork, NETWORK_AUDIT_THRESHOLDS as T } from "./network-audit";
import type { NetReq } from "./network";
import type { CdpResourceTiming } from "./request-detail";

const NO = -1;
/**
 * CDP timing of a request that spent `dns` / `connect` / `tls` opening its
 * connection (all -1 on a reused one) and `wait` for the first byte.
 */
const timing = (o: { dns?: number; connect?: number; tls?: number; wait?: number } = {}): CdpResourceTiming => {
  const dns = o.dns ?? 0;
  const connect = o.connect ?? 0;
  const tls = o.tls ?? 0;
  const fresh = dns + connect + tls > 0;
  const sent = dns + connect + tls + 0.1;
  return {
    requestTime: 0,
    dnsStart: fresh ? 0 : NO,
    dnsEnd: fresh ? dns : NO,
    connectStart: fresh ? dns : NO,
    connectEnd: fresh ? dns + connect + tls : NO,
    sslStart: fresh && tls > 0 ? dns + connect : NO,
    sslEnd: fresh && tls > 0 ? dns + connect + tls : NO,
    sendStart: sent - 0.1,
    sendEnd: sent,
    receiveHeadersEnd: sent + (o.wait ?? 20),
  };
};

let seq = 0;
/** A well-served request (h2, reused connection, brotli, a year of cache), with `o` on top. */
function req(url: string, o: Partial<NetReq> = {}): NetReq {
  const start = 1000 + seq++;
  return {
    url,
    type: "Script",
    startMono: 0,
    startEpochMs: start,
    endEpochMs: start + 50,
    encoded: 10_000,
    mimeType: "application/javascript",
    status: 200,
    protocol: "h2",
    connectionReused: true,
    connectionId: 1,
    contentEncoding: "br",
    cacheControl: "public, max-age=31536000, immutable",
    timing: timing(),
    ...o,
  };
}
const doc = (url = "https://a.test/") =>
  req(url, { type: "Document", mimeType: "text/html", cacheControl: "no-cache" });

const kinds = (reqs: NetReq[]) => auditNetwork(reqs).advice.map((a) => `${a.kind} ${a.origin}`);

describe("auditNetwork", () => {
  it("gives no advice for a well-served page", () => {
    expect(kinds([doc(), req("https://a.test/app.js"), req("https://a.test/app.css", { type: "Stylesheet" })])).toEqual([]);
  });

  it("audits nothing from requests with no response recorded (a report from before the recorder kept one)", () => {
    const old: NetReq = { url: "https://a.test/x.js", type: "Script", startMono: 0, startEpochMs: 1, endEpochMs: 9, encoded: 50_000 };
    expect(auditNetwork([old])).toEqual({ origins: [], advice: [] });
  });

  it("advises preconnect for another origin whose first connection was slow", () => {
    const font = req("https://fonts.test/f.woff2", {
      type: "Font",
      mimeType: "font/woff2",
      connectionReused: undefined,
      timing: timing({ dns: 40, connect: 50, tls: 60 }),
    });
    expect(auditNetwork([doc(), font]).advice).toEqual([
      { kind: "preconnect", origin: "https://fonts.test", requestCount: 1, ms: 150, kb: 9.8, urls: ["https://fonts.test/f.woff2"] },
    ]);
  });

  it("does not advise preconnect to the document's own origin, or under the setup threshold", () => {
    const page = { ...doc(), connectionReused: undefined, timing: timing({ dns: 100, connect: 100, tls: 100 }) };
    const quick = req("https://b.test/x.js", { connectionReused: undefined, timing: timing({ dns: T.preconnectSetupMs - 1 }) });
    expect(kinds([page, quick])).toEqual([]);
  });

  it("advises a long cache lifetime for static files fetched with a weak policy", () => {
    const reqs = [
      req("https://a.test/no-header.js", { cacheControl: undefined }),
      req("https://a.test/no-store.css", { type: "Stylesheet", cacheControl: "no-store" }),
      req("https://a.test/short.png", { type: "Image", mimeType: "image/png", cacheControl: "max-age=60" }),
      // an Expires header alone is a lifetime
      req("https://a.test/expires.js", { cacheControl: undefined, cacheExpires: true }),
      // an API response is not a static file
      req("https://a.test/api", { type: "Fetch", mimeType: "application/json", cacheControl: undefined }),
      // a cache hit or a 304 transferred nothing to save
      req("https://a.test/hit.js", { fromCache: true, cacheControl: undefined }),
      req("https://a.test/revalidated.js", { status: 304, cacheControl: "no-cache" }),
    ];
    const advice = auditNetwork(reqs).advice.filter((a) => a.kind === "cache-policy");
    expect(advice).toHaveLength(1);
    expect(advice[0]).toMatchObject({ origin: "https://a.test", requestCount: 3 });
    expect([...advice[0]!.urls].sort()).toEqual([
      "https://a.test/no-header.js",
      "https://a.test/no-store.css",
      "https://a.test/short.png",
    ]);
  });

  it("advises compression for text responses sent without a content encoding", () => {
    const reqs = [
      req("https://a.test/big.js", { encoded: 50 * 1024, contentEncoding: undefined }),
      req("https://a.test/identity.json", { type: "Fetch", mimeType: "application/json", encoded: 4096, contentEncoding: "identity" }),
      req("https://a.test/tiny.js", { encoded: T.compressMinBytes - 1, contentEncoding: undefined }),
      req("https://a.test/photo.jpg", { type: "Image", mimeType: "image/jpeg", contentEncoding: undefined }),
      // a cache hit's headers are not recorded: absent is not "uncompressed"
      req("https://a.test/hit.js", { fromCache: true, contentEncoding: undefined }),
    ];
    const [a] = auditNetwork(reqs).advice.filter((x) => x.kind === "compression");
    expect(a).toMatchObject({ origin: "https://a.test", requestCount: 2, kb: 54, urls: ["https://a.test/big.js", "https://a.test/identity.json"] });
  });

  it("reports redirect hops with the time they cost, by the URL first requested", () => {
    const r = req("https://a.test/new.js", { firstUrl: "http://a.test/old.js", redirectCount: 2, redirectMs: 180 });
    expect(auditNetwork([r]).advice).toEqual([
      { kind: "redirect", origin: "https://a.test", requestCount: 1, ms: 180, kb: 9.8, urls: ["http://a.test/old.js"] },
    ]);
  });

  it("reports responses the server took long to start, worst first", () => {
    const api = (path: string, wait: number) =>
      req(`https://api.test/${path}`, { type: "Fetch", mimeType: "application/json", timing: timing({ wait }) });
    const [a] = auditNetwork([api("slow", 900), api("slower", 1500), api("fast", T.serverWaitMs - 1)]).advice;
    expect(a).toMatchObject({ kind: "server-wait", origin: "https://api.test", requestCount: 2, ms: 2400, urls: ["https://api.test/slower", "https://api.test/slow"] });
  });

  it("turns the HTTP/1.x queueing finding into HTTP/2 advice per origin", () => {
    const advice = auditNetwork([], {
      connectionQueued: [
        { url: "http://old.test/a.js", origin: "http://old.test", protocol: "http/1.1", queueMs: 300, inFlight: 6 },
        { url: "http://old.test/b.js", origin: "http://old.test", protocol: "http/1.1", queueMs: 120, inFlight: 6 },
      ],
    }).advice;
    expect(advice).toEqual([
      { kind: "http2", origin: "http://old.test", requestCount: 2, ms: 420, kb: 0, urls: ["http://old.test/a.js", "http://old.test/b.js"] },
    ]);
  });

  it("turns the low-priority LCP image finding into fetchpriority advice", () => {
    const hero = req("https://a.test/hero.jpg", { type: "Image", mimeType: "image/jpeg", encoded: 200 * 1024 });
    const advice = auditNetwork([hero], {
      lcpLowPriority: { url: "https://a.test/hero.jpg", initialPriority: "Low", finalPriority: "High" },
    }).advice;
    expect(advice).toEqual([
      { kind: "lcp-priority", origin: "https://a.test", requestCount: 1, ms: 0, kb: 200, urls: ["https://a.test/hero.jpg"] },
    ]);
  });

  it("orders advice by the time it would save, then by bytes", () => {
    const reqs = [
      req("https://a.test/big.js", { encoded: 80 * 1024, contentEncoding: undefined }),
      req("https://b.test/x", { type: "Fetch", mimeType: "application/json", timing: timing({ wait: 700 }) }),
    ];
    expect(kinds(reqs)).toEqual(["server-wait https://b.test", "compression https://a.test"]);
  });

  it("summarises each origin's protocol, connections, setup and server wait", () => {
    const reqs = [
      req("https://a.test/1.js", { connectionReused: undefined, connectionId: 1, timing: timing({ dns: 5, connect: 10, tls: 15, wait: 30 }) }),
      req("https://a.test/2.js", { connectionId: 1, timing: timing({ wait: 10 }) }),
      req("https://a.test/3.js", { connectionId: 2, connectionReused: undefined, timing: timing({ connect: 10, wait: 20 }) }),
      req("https://a.test/4.js", { fromCache: true }),
    ];
    expect(auditNetwork(reqs).origins).toEqual([
      { origin: "https://a.test", requestCount: 3, protocols: ["h2"], connections: 2, setupMs: 40, medianWaitMs: 20, encodedKB: 29.3 },
    ]);
  });
});
