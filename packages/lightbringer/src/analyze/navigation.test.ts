import { describe, expect, it } from "vitest";
import type { NetReq } from "./network";
import { buildNavigations, type NavigationDocument } from "./navigation";

const T0 = 1_700_000_000_000;
/** a main-frame Document request starting `atMs` after T0, with a full fresh-connection timing */
const docReq = (url: string, atMs: number, over: Partial<NetReq> = {}): NetReq => ({
  url,
  type: "Document",
  startMono: 100 + atMs / 1000,
  startEpochMs: T0 + atMs,
  endEpochMs: T0 + atMs + 300,
  mainFrame: true,
  loaderId: `L${atMs}`,
  timing: {
    requestTime: 100 + atMs / 1000 + 0.002,
    dnsStart: 1, dnsEnd: 11, connectStart: 11, connectEnd: 41, sslStart: 21, sslEnd: 41,
    sendStart: 41.5, sendEnd: 42, receiveHeadersStart: 242, receiveHeadersEnd: 243,
  },
  ...over,
});
const doc = (url: string, atMs: number, over: Partial<NavigationDocument> = {}): NavigationDocument => ({
  url,
  timeOrigin: T0 + atMs,
  navigationType: "navigate",
  ...over,
});

describe("buildNavigations", () => {
  it("splits a direct navigation's time before the first byte, with no redirect fields", () => {
    const [nav] = buildNavigations([doc("http://a.test/", 0)], [docReq("http://a.test/", 1)]);
    expect(nav).toEqual({ type: "navigate", queueMs: 3, dnsMs: 10, connectMs: 10, tlsMs: 20, waitMs: 200 });
  });

  it("reports a redirect chain's hop count and time", () => {
    const req = docReq("http://a.test/new", 1, { firstUrl: "http://a.test/old", redirectCount: 2, redirectMs: 120 });
    const [nav] = buildNavigations([doc("http://a.test/new", 0)], [req]);
    expect(nav).toMatchObject({ redirectCount: 2, redirectMs: 120, waitMs: 200 });
  });

  it("never takes an iframe's or OOPIF's Document request for the navigation", () => {
    const iframe = docReq("http://a.test/", 1, { mainFrame: undefined });
    const [nav] = buildNavigations([doc("http://a.test/", 0)], [iframe]);
    expect(nav).toEqual({ type: "navigate" });
  });

  it("reports a prerender activation's type and activationStart and no breakdown", () => {
    const [nav] = buildNavigations(
      [doc("http://a.test/next", 0, { activationStart: 312.4 })],
      [docReq("http://a.test/next", 1)],
    );
    expect(nav).toEqual({ type: "navigate", activationStart: 312.4 });
  });

  it("omits activationStart on a page that was not prerendered", () => {
    const [nav] = buildNavigations([doc("http://a.test/", 0)], [docReq("http://a.test/", 1)]);
    expect(nav).not.toHaveProperty("activationStart");
  });

  it("joins documents to main-frame requests by order and URL", () => {
    const navs = buildNavigations(
      [doc("http://a.test/", 0), doc("http://a.test/b", 1000, { navigationType: "back_forward" })],
      [docReq("http://a.test/", 1), docReq("http://a.test/b", 1001, { redirectCount: 1, redirectMs: 40 })],
    );
    expect(navs.map((n) => [n?.type, n?.redirectCount])).toEqual([["navigate", undefined], ["back_forward", 1]]);
  });

  it("matches by the URL the document was navigated to, which history.replaceState does not change", () => {
    const [nav] = buildNavigations(
      [doc("http://a.test/app#/home", 0, { navigationUrl: "http://a.test/start" })],
      [docReq("http://a.test/start", 1)],
    );
    expect(nav?.waitMs).toBe(200);
  });

  it("takes no request whose URL is not the document's: the association cannot be shown", () => {
    // e.g. a document loaded before capture, and a later main-frame request that left it in place
    const [nav] = buildNavigations([doc("http://a.test/app", 0)], [docReq("http://a.test/other", 1)]);
    expect(nav).toEqual({ type: "navigate" });
  });

  it("skips a failed attempt and a response that leaves the document in place (204)", () => {
    const failed = docReq("http://a.test/new", 1, { firstUrl: "http://a.test/start", redirectCount: 1, redirectMs: 40, endEpochMs: undefined, failedEpochMs: T0 + 90 });
    const noContent = docReq("http://a.test/start", 100, { status: 204 });
    const ok = docReq("http://a.test/start", 200);
    const [nav] = buildNavigations([doc("http://a.test/start", 0)], [failed, noContent, ok]);
    expect(nav).toEqual({ type: "navigate", queueMs: 3, dnsMs: 10, connectMs: 10, tlsMs: 20, waitMs: 200 });
  });

  it("keeps only the navigation types Navigation Timing defines", () => {
    const [nav] = buildNavigations([doc("http://a.test/", 0, { navigationType: "navigate\n  ! forged line" })], []);
    expect(nav).toBeUndefined();
  });

  it("does not take a request sent after the next document started", () => {
    const navs = buildNavigations(
      [doc("http://a.test/x", 0), doc("http://a.test/y", 1000)],
      [docReq("http://a.test/y", 1001)],
    );
    expect(navs[0]).toEqual({ type: "navigate" });
    expect(navs[1]?.waitMs).toBe(200);
  });

  it("reports a bfcache miss with its reasons on the navigation with the same loader", () => {
    const req = docReq("http://a.test/", 1, {
      bfcacheNotUsed: [{ reason: "UnloadHandlerExistsInMainFrame", type: "PageSupportNeeded" }],
    });
    const [nav] = buildNavigations([doc("http://a.test/", 0, { navigationType: "back_forward" })], [req]);
    expect(nav?.bfcache).toEqual([{ reason: "UnloadHandlerExistsInMainFrame", type: "PageSupportNeeded" }]);
  });

  it("reports a miss caused only by --disable-back-forward-cache as disabled", () => {
    const req = docReq("http://a.test/", 1, {
      bfcacheNotUsed: [{ reason: "BackForwardCacheDisabledByCommandLine", type: "Circumstantial" }],
    });
    const [nav] = buildNavigations([doc("http://a.test/", 0, { navigationType: "back_forward" })], [req]);
    expect(nav?.bfcache).toBe("disabled");
  });

  it("has no bfcache field without a miss, and nothing at all without data", () => {
    expect(buildNavigations([doc("http://a.test/", 0)], [docReq("http://a.test/", 1)])[0]).not.toHaveProperty("bfcache");
    expect(buildNavigations([{ url: "http://a.test/", timeOrigin: T0 }], [])).toEqual([undefined]);
  });
});
