import { describe, expect, it } from "vitest";
import {
  buildSpanNetwork,
  countWaves,
  isThirdParty,
  registrableDomain,
  summarizeInitiator,
  unionLength,
  type NetReq,
} from "./network";

describe("registrableDomain", () => {
  it("collapses subdomains to eTLD+1", () => {
    expect(registrableDomain("a.b.example.com")).toBe("example.com");
  });
  it("keeps the third label for known multi-part suffixes", () => {
    expect(registrableDomain("foo.bar.co.jp")).toBe("bar.co.jp");
  });
  it("passes IPv4 through untouched", () => {
    expect(registrableDomain("127.0.0.1")).toBe("127.0.0.1");
  });
});

describe("isThirdParty", () => {
  it("treats a different registrable domain as third-party", () => {
    expect(isThirdParty("https://cdn.other.com/a.js", "example.com")).toBe(true);
  });
  it("treats a subdomain of the page domain as first-party", () => {
    expect(isThirdParty("https://api.example.com/x", "example.com")).toBe(false);
  });
  it("treats data: / inline as first-party", () => {
    expect(isThirdParty("data:text/js,1", "example.com")).toBe(false);
  });
});

describe("unionLength", () => {
  it("merges overlapping intervals", () => {
    expect(unionLength([[0, 10], [5, 15]])).toBe(15);
  });
  it("sums disjoint intervals", () => {
    expect(unionLength([[0, 10], [20, 25]])).toBe(15);
  });
});

describe("countWaves", () => {
  it("counts fully-parallel requests as one wave", () => {
    expect(countWaves([[0, 10], [1, 9], [2, 8]])).toBe(1);
  });
  it("counts a serial chain as N waves", () => {
    expect(countWaves([[0, 10], [11, 20], [21, 30]])).toBe(3);
  });
});

describe("buildSpanNetwork", () => {
  const span = { startEpochMs: 1000, endEpochMs: 2000 };
  it("splits first- vs third-party bytes and busy time", () => {
    const reqs: NetReq[] = [
      { url: "https://example.com/app.js", type: "Script", startMono: 0, startEpochMs: 1000, endEpochMs: 1500, encoded: 1024 },
      { url: "https://ads.other.com/t.js", type: "Script", startMono: 0, startEpochMs: 1200, endEpochMs: 1800, encoded: 2048 },
    ];
    const net = buildSpanNetwork(span, reqs, "example.com");
    expect(net.requestCount).toBe(2);
    expect(net.thirdParty.requestCount).toBe(1);
    expect(net.thirdParty.encodedKB).toBe(2);
    expect(net.thirdParty.byDomain[0]?.domain).toBe("other.com");
  });
  it("ignores requests outside the span window", () => {
    const reqs: NetReq[] = [
      { url: "https://example.com/late.js", type: "Script", startMono: 0, startEpochMs: 5000, endEpochMs: 6000, encoded: 1024 },
    ];
    expect(buildSpanNetwork(span, reqs, "example.com").requestCount).toBe(0);
  });
});

// B2 (2026-09-24 evaluation): a request started by one span and still running
// through the next spans used to be counted, with its bytes, in every span it
// overlapped, so a click that fired nothing read `requestCount: 2`.
describe("buildSpanNetwork attributes a request to the span it started in", () => {
  const first = { startEpochMs: 1000, endEpochMs: 1050 };
  const second = { startEpochMs: 1150, endEpochMs: 1200 };
  const third = { startEpochMs: 1300, endEpochMs: 1380 };
  // fired 30 ms into `first`, answered 300 ms later: in flight through `second`
  // and into `third`.
  const delayed: NetReq = {
    url: "https://example.com/api/item/6", type: "Fetch", startMono: 0,
    startEpochMs: 1030, endEpochMs: 1335, encoded: 2048,
  };
  it("counts it, its bytes and its full duration on the span that fired it", () => {
    const net = buildSpanNetwork(first, [delayed], "example.com");
    expect(net.requestCount).toBe(1);
    expect(net.encodedKB).toBe(2);
    expect(net.requests).toEqual([
      expect.objectContaining({ startOffsetMs: 30, durationMs: 305 }),
    ]);
    // busy time stays what the span itself saw of the network
    expect(net.busyMs).toBe(20);
  });
  it("does not count it on later spans it only overlaps, which still see the network busy", () => {
    for (const span of [second, third]) {
      const net = buildSpanNetwork(span, [delayed], "example.com");
      expect(net.requestCount).toBe(0);
      expect(net.encodedKB).toBe(0);
      expect(net.requests).toEqual([]);
      expect(net.thirdParty.requestCount).toBe(0);
      expect(net.byInitiator).toEqual([]);
      expect(net.waves).toBe(0);
    }
    expect(buildSpanNetwork(second, [delayed], "example.com").busyMs).toBe(50);
    expect(buildSpanNetwork(third, [delayed], "example.com").busyMs).toBe(35);
  });
  it("flags a request with no response yet instead of passing 0 off as its duration", () => {
    const pending: NetReq = { ...delayed, endEpochMs: undefined, encoded: undefined };
    const net = buildSpanNetwork(first, [pending], "example.com");
    expect(net.requestCount).toBe(1);
    expect(net.requests[0]).toMatchObject({ durationMs: 0, unfinished: true });
    expect(buildSpanNetwork(first, [delayed], "example.com").requests[0]).not.toHaveProperty("unfinished");
  });
});

// B2 follow-up (2026-09-24 evaluation): under the networkidle settle a click
// that fires a fetch closes a few ms after the fetch starts, so its
// durationMs never includes a delay fault on that fetch. `settledMs` is when
// the span's own requests were done.
describe("buildSpanNetwork settledMs", () => {
  const click = { startEpochMs: 1000, endEpochMs: 1005 };
  const req = (startEpochMs: number, endEpochMs: number | undefined, url = "https://example.com/api/x"): NetReq => ({
    url, type: "Fetch", startMono: 0, startEpochMs, endEpochMs, encoded: 100,
  });
  it("is the end of the last request the span started, past the span's end", () => {
    const net = buildSpanNetwork(click, [req(1002, 1302), req(1003, 1040)], "example.com");
    expect(net.settledMs).toBe(302);
    expect(net).not.toHaveProperty("settledUnfinished");
  });
  it("is absent when the span started no request, even while an earlier one runs", () => {
    const net = buildSpanNetwork(click, [req(900, 1300)], "example.com");
    expect(net.busyMs).toBe(5);
    expect(net).not.toHaveProperty("settledMs");
    expect(net).not.toHaveProperty("settledUnfinished");
  });
  it("is computed over every own request, before the detail list is capped", () => {
    const span = { startEpochMs: 0, endEpochMs: 1000 };
    // 20 slow requests fill the slowest-first list; a short late one ends last.
    const slow = Array.from({ length: 20 }, (_, i) => req(0, 100 + i, `https://example.com/s${i}`));
    const net = buildSpanNetwork(span, [...slow, req(500, 510, "https://example.com/late")], "example.com");
    expect(net.requests).toHaveLength(20);
    expect(net.requests.some((r) => r.url.endsWith("/late"))).toBe(false);
    expect(net.settledMs).toBe(510);
  });
  it("leaves an unfinished request out rather than inventing its end, and flags it", () => {
    const partial = buildSpanNetwork(click, [req(1002, 1302), req(1003, undefined)], "example.com");
    expect(partial.settledMs).toBe(302);
    expect(partial.settledUnfinished).toBe(true);
    const none = buildSpanNetwork(click, [req(1003, undefined)], "example.com");
    expect(none).not.toHaveProperty("settledMs");
    expect(none.settledUnfinished).toBe(true);
  });
  it("counts a failed / aborted request at the time it failed, and lists it as failed with that duration", () => {
    const aborted: NetReq = { ...req(1003, undefined), failedEpochMs: 1150 };
    const net = buildSpanNetwork(click, [req(1002, 1040), aborted], "example.com");
    expect(net.settledMs).toBe(150);
    expect(net).not.toHaveProperty("settledUnfinished");
    const entry = net.requests.find((r) => r.failed);
    expect(entry).toMatchObject({ durationMs: 147, failed: true });
    expect(entry).not.toHaveProperty("unfinished");
  });
  it("keeps a request that failed late in the capped slowest-first list", () => {
    const span = { startEpochMs: 0, endEpochMs: 10_000 };
    // A request held open until a timeout failed it, among 20 finished ones.
    const finished = Array.from({ length: 20 }, (_, i) => req(0, 100 + i, `https://example.com/s${i}`));
    const hung: NetReq = { ...req(10, undefined, "https://example.com/api/hung"), failedEpochMs: 8010 };
    const net = buildSpanNetwork(span, [...finished, hung], "example.com");
    expect(net.requests).toHaveLength(20);
    expect(net.requests[0]).toMatchObject({ url: "https://example.com/api/hung", durationMs: 8000, failed: true });
  });
});

// A page that polls an endpoint keeps a request in every step: each span
// counted the polls as its own requests and, on a load, each poll as its own
// waterfall wave. `backgroundRequests` / `foregroundWaves` set them apart.
describe("buildSpanNetwork: background polling", () => {
  const O = "http://127.0.0.1";
  const req = (url: string, start: number, ms = 2): NetReq => ({
    url,
    type: "Fetch",
    startMono: 0,
    startEpochMs: start,
    endEpochMs: start + ms,
    encoded: 100,
  });
  // One request every `every` ms on [from, to).
  const poll = (url: (i: number) => string, from: number, to: number, every: number): NetReq[] =>
    Array.from({ length: Math.ceil((to - from) / every) }, (_, i) => req(url(i), from + i * every));

  it("counts the requests of a poll that ran before the span as background", () => {
    const reqs = poll(() => `${O}/api/status`, 0, 12_000, 100);
    const net = buildSpanNetwork({ startEpochMs: 10_000, endEpochMs: 12_000 }, reqs, "127.0.0.1");
    expect(net.requestCount).toBe(20);
    expect(net.backgroundRequests).toBe(20);
    expect(net.requests.every((r) => r.polled)).toBe(true);
  });

  it("drops a cache-busting query from the endpoint", () => {
    const reqs = poll((i) => `${O}/api/tick?${i}`, 0, 12_000, 50);
    const net = buildSpanNetwork({ startEpochMs: 10_000, endEpochMs: 12_000 }, reqs, "127.0.0.1");
    expect(net.backgroundRequests).toBe(40);
  });

  it("keeps a step's own burst on top of the poll as its own", () => {
    const reqs = [
      ...poll(() => `${O}/api/status`, 0, 12_000, 100),
      ...Array.from({ length: 40 }, (_, i) => req(`${O}/api/chat?q=${i}`, 10_050 + i)),
      // A burst to the polled endpoint itself: only the poll's rate is background.
      ...Array.from({ length: 30 }, () => req(`${O}/api/status`, 10_500)),
    ];
    const net = buildSpanNetwork({ startEpochMs: 10_000, endEpochMs: 12_000 }, reqs, "127.0.0.1");
    expect(net.requestCount).toBe(90);
    // rate 10/s × 2 s + 1 = 21 of the 50 /api/status requests.
    expect(net.backgroundRequests).toBe(21);
  });

  it("does not count a poll the span started, or a slow one", () => {
    const started = poll(() => `${O}/api/status`, 10_000, 14_000, 50);
    expect(
      buildSpanNetwork({ startEpochMs: 10_000, endEpochMs: 12_000 }, started, "127.0.0.1").backgroundRequests,
    ).toBeUndefined();
    // Every 2.5 s: two in the 5 s before the span, not a poll that keeps the page busy.
    const slow = poll(() => `${O}/api/status`, 0, 12_000, 2500);
    expect(
      buildSpanNetwork({ startEpochMs: 10_000, endEpochMs: 12_000 }, slow, "127.0.0.1").backgroundRequests,
    ).toBeUndefined();
  });

  it("leaves a poll that runs on after the span out of foregroundWaves", () => {
    const load = { startEpochMs: 0, endEpochMs: 5000 };
    const chain = ["a", "b", "c", "d", "e", "f"].map((p, i) => req(`${O}/api/chain/${p}`, 20 + i * 50, 45));
    const reqs = [req(`${O}/`, 0, 15), ...chain, ...poll(() => `${O}/api/status`, 100, 9000, 100)];
    const net = buildSpanNetwork(load, reqs, "127.0.0.1");
    expect(net.waves).toBeGreaterThan(40);
    expect(net.foregroundWaves).toBe(7);
    // Nothing polled before the load: none of its requests is background.
    expect(net.backgroundRequests).toBeUndefined();
    // A click navigated right after the load: the poll in the load is still one.
    expect(buildSpanNetwork(load, reqs, "127.0.0.1", [0, 5050]).foregroundWaves).toBe(7);
    // Back-to-back long-polls, each with a new cursor: one wave each, still a poll.
    const lp = [req(`${O}/`, 0, 15), ...[0, 1, 2, 3].map((i) => req(`${O}/api/lp?c=${i}`, 20 + i * 1201, 1200))];
    expect(buildSpanNetwork(load, lp, "127.0.0.1", [0]).waves).toBe(5);
    expect(buildSpanNetwork(load, lp, "127.0.0.1", [0]).foregroundWaves).toBe(1);
    // A chain of pages of one endpoint, each fetched as the last one answers: all its waves stay.
    const pages = [1, 2, 3, 4, 5, 6].map((n) => req(`${O}/api/items?page=${n}`, n * 50, 48));
    const paged = buildSpanNetwork(load, [req(`${O}/`, 0, 15), ...pages], "127.0.0.1");
    expect(paged.waves).toBe(7);
    expect(paged.foregroundWaves).toBeUndefined();
    expect(paged.requests.some((r) => r.polled)).toBe(false);
    // Scripts of one path queued behind each other are not a poll, gaps or not.
    const scripts = [1, 2, 3, 4, 5].map((n) => ({ ...req(`${O}/embed/player.js?v=${n}`, n * 100, 40), type: "Script" }));
    const queued = buildSpanNetwork(load, [req(`${O}/`, 0, 15), ...scripts], "127.0.0.1");
    expect(queued.waves).toBe(6);
    expect(queued.foregroundWaves).toBeUndefined();
  });
});

// A poll repeats within one step; a fetch that every step fires again, or a
// burst fired before the step, only looks like one when the steps are not
// told apart. Pages with no timer must keep their findings.
describe("buildSpanNetwork: a page that does not poll", () => {
  const O = "http://127.0.0.1";
  const req = (url: string, start: number, ms = 2): NetReq => ({
    url, type: "Fetch", startMono: 0, startEpochMs: start, endEpochMs: start + ms, encoded: 100,
  });
  const burst = (url: (i: number) => string, at: number, n: number): NetReq[] =>
    Array.from({ length: n }, (_, i) => req(url(i), at, 20));
  // A load at 0, then a click every 300 ms, each 200 ms long.
  const load = { startEpochMs: 0, endEpochMs: 400 };
  const stepStarts = [0, 700, 1000, 1300, 1600];

  it("does not read a fetch that each step fires again as a poll", () => {
    // Each step runs the same 6-endpoint chain, and fetches /api/user twice at once.
    const step = (t: number) => [
      ...["a", "b", "c", "d", "e", "f"].map((p, i) => req(`${O}/api/chain/${p}`, t + 10 + i * 50, 45)),
      req(`${O}/api/user`, t + 10, 20),
      req(`${O}/api/user`, t + 10, 20),
    ];
    const reqs = [req(`${O}/`, 0, 5), ...stepStarts.flatMap(step)];
    const net = buildSpanNetwork(load, reqs, "127.0.0.1", [0], stepStarts);
    expect(net.waves).toBe(7);
    expect(net.foregroundWaves).toBeUndefined();
    expect(net.requests.some((r) => r.polled)).toBe(false);
    // Without the step starts, the steps' refetches are one stretch: a poll.
    expect(buildSpanNetwork(load, reqs, "127.0.0.1", [0]).foregroundWaves).toBe(1);
  });

  it("does not count a burst before the span to the same endpoint as background", () => {
    // The same 40 queries, at a load or an earlier click, then in the span.
    const same = [...burst((i) => `${O}/api/chat?q=${i}`, 8000, 40), ...burst((i) => `${O}/api/chat?q=${i}`, 10_000, 40)];
    const span = { startEpochMs: 10_000, endEpochMs: 12_000 };
    const net = buildSpanNetwork(span, same, "127.0.0.1", [0], [0, 8000, 10_000]);
    expect(net.requestCount).toBe(40);
    expect(net.backgroundRequests).toBeUndefined();
    // Even with no step starts but the span's own (a single-endpoint API: GraphQL).
    const gql = [...burst(() => `${O}/graphql`, 200, 10), ...burst(() => `${O}/graphql`, 3000, 40)];
    expect(buildSpanNetwork({ startEpochMs: 3000, endEpochMs: 5000 }, gql, "127.0.0.1", [0]).backgroundRequests).toBeUndefined();
    // Two clicks 2.1 s apart, each firing 20 events at a collector.
    const collect = [...burst((i) => `${O}/api/collect?i=${i}`, 0, 20), ...burst((i) => `${O}/api/collect?i=${i}`, 2100, 20)];
    expect(buildSpanNetwork({ startEpochMs: 2100, endEpochMs: 4100 }, collect, "127.0.0.1").backgroundRequests).toBeUndefined();
  });

  it("still finds a poll with the step starts given, at its rate only", () => {
    const span = { startEpochMs: 10_000, endEpochMs: 12_000 };
    const steps = [0, 4000, 6000, 8000, 10_000];
    const poll = Array.from({ length: 120 }, (_, i) => req(`${O}/graphql`, i * 100));
    const pollNet = buildSpanNetwork(span, poll, "127.0.0.1", [0], steps);
    expect(pollNet.backgroundRequests).toBe(20);
    expect(pollNet.requests.every((r) => r.polled)).toBe(true);
    // A burst before the span to the polled endpoint does not raise the poll's rate:
    // (50 + 1) / 5 s × 2 s + 1 = 22 of the span's 50 (the next poll repeats the
    // burst's last request), not (50 + 30) / 5 s × 2 s + 1 = 33.
    const reqs = [...poll, ...burst(() => `${O}/graphql`, 7000, 30), ...burst(() => `${O}/graphql`, 10_500, 30)];
    expect(buildSpanNetwork(span, reqs, "127.0.0.1", [0], steps).backgroundRequests).toBe(22);
  });
});

// A batch fired at once (more than four requests to the endpoint together)
// repeats nothing, so batches fired one after another are not a poll however
// many of them there are.
describe("buildSpanNetwork: batches of requests are not a poll", () => {
  const O = "http://127.0.0.1";
  const req = (url: string, start: number, ms = 2): NetReq => ({
    url, type: "Fetch", startMono: 0, startEpochMs: start, endEpochMs: start + ms, encoded: 100,
  });
  const load = { startEpochMs: 0, endEpochMs: 5000 };
  const doc = req(`${O}/`, 0, 15);
  // Batch b: ten requests to one path at once, each 20 ms; the next starts 100 ms after it is over.
  const batches = (n: number, url = (b: number, i: number) => `${O}/api/items?b=${b}&i=${i}`) =>
    Array.from({ length: n }, (_, b) =>
      Array.from({ length: 10 }, (_, i) => req(url(b, i), 20 + b * 120, 20)),
    ).flat();

  it("does not read dependent batches of concurrent requests as a poll", () => {
    const net = buildSpanNetwork(load, [doc, ...batches(4)], "127.0.0.1", [0]);
    expect(net.waves).toBe(5);
    expect(net.requests.some((r) => r.polled)).toBe(false);
    // Nothing polled: the waterfall reads all five waves.
    expect(net.foregroundWaves ?? net.waves).toBe(5);
    expect(net.foregroundWaves).toBeUndefined();
    // The same URL in every batch (a GraphQL endpoint) is no poll either.
    const gql = buildSpanNetwork(load, [doc, ...batches(4, () => `${O}/graphql`)], "127.0.0.1", [0]);
    expect(gql.requests.some((r) => r.polled)).toBe(false);
    // Nor are many batches with a timer between them: each batch breaks the run.
    const many = buildSpanNetwork(load, [doc, ...batches(30)], "127.0.0.1", [0]);
    expect(many.requests.some((r) => r.polled)).toBe(false);
  });

  it("does not read a few URLs each fetched twice at once as a retry loop", () => {
    const reqs = [doc, ...["A", "A", "B", "B", "C", "C"].map((q, i) => req(`${O}/api/items?q=${q}`, 20 + i * 10, 2))];
    const net = buildSpanNetwork(load, reqs, "127.0.0.1", [0]);
    expect(net.requests.some((r) => r.polled)).toBe(false);
    expect(net.foregroundWaves).toBeUndefined();
  });

  it("still finds four sequential requests with a timer between them", () => {
    const reqs = [doc, ...[0, 1, 2, 3].map((i) => req(`${O}/api/status`, 100 + i * 300, 20))];
    const net = buildSpanNetwork(load, reqs, "127.0.0.1", [0]);
    expect(net.requests.filter((r) => r.polled)).toHaveLength(4);
    expect(net.waves).toBe(5);
    expect(net.foregroundWaves).toBe(1);
  });

  it("keeps a poll whose one slow cycle overlaps the next", () => {
    // Every 200 ms; the 7th response takes 300 ms, so the 8th starts before it is over.
    const reqs = Array.from({ length: 60 }, (_, i) => req(`${O}/api/status`, i * 200, i === 56 ? 300 : 10));
    const net = buildSpanNetwork({ startEpochMs: 10_000, endEpochMs: 12_000 }, reqs, "127.0.0.1", [0]);
    expect(net.requests.every((r) => r.polled)).toBe(true);
    expect(net.backgroundRequests).toBe(10);
    // The overlap in the span: still a poll, and its rate before the span is whole.
    const early = Array.from({ length: 60 }, (_, i) => req(`${O}/api/status`, i * 200, i === 52 ? 300 : 10));
    const net2 = buildSpanNetwork({ startEpochMs: 10_000, endEpochMs: 12_000 }, early, "127.0.0.1", [0]);
    expect(net2.requests.every((r) => r.polled)).toBe(true);
    expect(net2.backgroundRequests).toBe(10);
  });

  it("keeps a poll with a concurrent burst to the same endpoint in the span", () => {
    const poll = Array.from({ length: 120 }, (_, i) => req(`${O}/api/status`, i * 100));
    const burst = Array.from({ length: 10 }, () => req(`${O}/api/status`, 10_550, 20));
    const net = buildSpanNetwork({ startEpochMs: 10_000, endEpochMs: 12_000 }, [...poll, ...burst], "127.0.0.1", [0]);
    expect(net.requests.every((r) => r.polled)).toBe(true);
    expect(net.backgroundRequests).toBe(21);
  });

  it("finds a poll that fires more than one request to the endpoint each tick", () => {
    const span = { startEpochMs: 10_000, endEpochMs: 12_000 };
    // A timer's Promise.all of two queries of one path, every 100 ms.
    const pair = Array.from({ length: 150 }, (_, i) => [
      req(`${O}/api/status?id=1`, i * 100, 15),
      req(`${O}/api/status?id=2`, i * 100, 15),
    ]).flat();
    const net = buildSpanNetwork(span, pair, "127.0.0.1", [0]);
    expect(net.requests.every((r) => r.polled)).toBe(true);
    expect(net.foregroundWaves).toBe(0);
    // Two widgets polling one URL on the same timer, every 500 ms.
    const widgets = Array.from({ length: 40 }, (_, i) => [
      req(`${O}/api/notifications`, i * 500, 20),
      req(`${O}/api/notifications`, i * 500 + 2, 20),
    ]).flat();
    const net2 = buildSpanNetwork(span, widgets, "127.0.0.1", [0]);
    expect(net2.requests.every((r) => r.polled)).toBe(true);
    expect(net2.foregroundWaves).toBe(0);
    // Dependent pairs of different queries, each fired as soon as the last
    // answered, are a chain: no poll.
    const pages = Array.from({ length: 6 }, (_, b) => [
      req(`${O}/api/items?p=${2 * b}`, 20 + b * 22, 20),
      req(`${O}/api/items?p=${2 * b + 1}`, 20 + b * 22, 20),
    ]).flat();
    expect(buildSpanNetwork(load, [doc, ...pages], "127.0.0.1", [0]).requests.some((r) => r.polled)).toBe(false);
  });

  it("finds a poll that starts inside the span, and long-polls", () => {
    const load2 = { startEpochMs: 0, endEpochMs: 2000 };
    const late = [doc, ...Array.from({ length: 8 }, (_, i) => req(`${O}/api/tick?${i}`, 1500 + i * 250, 5))];
    const net = buildSpanNetwork(load2, late, "127.0.0.1", [0]);
    // 1500, 1750 and 2000 (the span end is inclusive) are the span's.
    expect(net.requests.filter((r) => r.polled)).toHaveLength(3);
    expect(net.foregroundWaves).toBe(1);
    // Long-polls, the same URL reconnected at once, each held 1.2 s.
    const lp = [doc, ...[0, 1, 2, 3].map((i) => req(`${O}/api/lp`, 20 + i * 1200, 1200))];
    expect(buildSpanNetwork(load, lp, "127.0.0.1", [0]).foregroundWaves).toBe(1);
  });
});

describe("buildSpanNetwork: polling stops at a navigation", () => {
  const O = "http://127.0.0.1";
  const req = (url: string, start: number, ms = 2): NetReq => ({
    url, type: "Fetch", startMono: 0, startEpochMs: start, endEpochMs: start + ms, encoded: 100,
  });
  it("does not count the next pages' loads as a poll of this load", () => {
    // Three quick navigations after the load, each running the same chain once.
    const chain = (t: number) => ["a", "b", "c"].map((p, i) => req(`${O}/api/chain/${p}`, t + 10 + i * 50, 45));
    const reqs = [0, 400, 800, 1200].flatMap((t) => [req(`${O}/`, t, 5), ...chain(t)]);
    const load = { startEpochMs: 0, endEpochMs: 300 };
    expect(buildSpanNetwork(load, reqs, "127.0.0.1").foregroundWaves).toBeDefined();
    const net = buildSpanNetwork(load, reqs, "127.0.0.1", [1, 401, 801, 1201]);
    expect(net.waves).toBe(4);
    expect(net.foregroundWaves).toBeUndefined();
  });
  it("does not count the previous page's poll as this document's", () => {
    const reqs = Array.from({ length: 50 }, (_, i) => req(`${O}/api/status`, i * 100));
    // A document started at 4000 (a click navigated); the span at 4100 sees one poll before it.
    const net = buildSpanNetwork({ startEpochMs: 4100, endEpochMs: 4900 }, reqs, "127.0.0.1", [0, 4000]);
    expect(net.backgroundRequests).toBeUndefined();
    // A span that loaded the document has no before.
    expect(buildSpanNetwork({ startEpochMs: 3950, endEpochMs: 4900 }, reqs, "127.0.0.1", [0, 4000]).backgroundRequests).toBeUndefined();
    expect(buildSpanNetwork({ startEpochMs: 3950, endEpochMs: 4900 }, reqs, "127.0.0.1", [0]).backgroundRequests).toBe(10);
  });
});

// A tick of a poll is not always the same: its queries change (a cursor, a
// cache-buster), its size changes, a slow cycle or an unrelated request to
// the endpoint overlaps one, two timers on one endpoint now and then fire
// together. None of these is a batch, so the poll still repeats.
describe("buildSpanNetwork: a poll whose ticks vary", () => {
  const O = "http://127.0.0.1";
  const req = (url: string, start: number, ms = 20): NetReq => ({
    url, type: "Fetch", startMono: 0, startEpochMs: start, endEpochMs: start + ms, encoded: 2048,
  });
  const span = { startEpochMs: 10_000, endEpochMs: 12_000 };
  const polled = (reqs: NetReq[], steps?: number[]) => {
    const net = buildSpanNetwork(span, reqs, "127.0.0.1", [0], steps);
    return { net, all: net.requests.length > 0 && net.requests.every((r) => r.polled) };
  };
  const range = (n: number) => Array.from({ length: n }, (_, i) => i);

  it("finds a Promise.all whose queries change each tick", () => {
    const since = range(24).flatMap((i) => [
      req(`${O}/api/feed?kind=a&since=${i * 500 - 500}`, i * 500),
      req(`${O}/api/feed?kind=b&since=${i * 500 - 500}`, i * 500),
    ]);
    const { net, all } = polled(since);
    expect(all).toBe(true);
    expect(net.backgroundRequests).toBe(8);
    expect(net.foregroundWaves).toBe(0);
    const buster = range(30).flatMap((i) => [
      req(`${O}/api/price?sym=A&_=${i}`, i * 500),
      req(`${O}/api/price?sym=B&_=${i}`, i * 500),
    ]);
    expect(polled(buster).all).toBe(true);
  });

  it("finds a poll whose tick size changes", () => {
    const items = range(24).flatMap((i) => range(1 + (i % 2)).map((j) => req(`${O}/api/item?id=${j}`, i * 500)));
    expect(polled(items).all).toBe(true);
  });

  it("finds two polls of one endpoint at different rates", () => {
    const two = (a: string, b: string) => [
      ...range(40).map((i) => req(a, i * 300, 50)),
      ...range(27).map((i) => req(b, i * 450, 50)),
    ];
    expect(polled(two(`${O}/api/status?w=a`, `${O}/api/status?w=b`)).all).toBe(true);
    expect(polled(two(`${O}/graphql`, `${O}/graphql`)).all).toBe(true);
    // Every 300 ms and every 600 ms on one URL, in 2 s steps.
    const n = range(60).flatMap((i) => [req(`${O}/api/n`, i * 300), ...(i % 2 ? [] : [req(`${O}/api/n`, i * 300 + 1)])]);
    expect(polled(n, range(8).map((s) => s * 2000)).all).toBe(true);
  });

  it("keeps a slow poll that one irregular tick overlaps", () => {
    const other = [...range(12).map((i) => req(`${O}/api/status`, i * 1000)), req(`${O}/api/status?x=1`, 7005)];
    expect(polled(other).net.backgroundRequests).toBe(2);
    expect(polled(other).all).toBe(true);
    const slow = range(12).map((i) => req(`${O}/api/status?t=${i}`, i * 1000, i === 7 ? 1100 : 20));
    expect(polled(slow).all).toBe(true);
  });

  it("keeps a poll whose responses are now and then slower than its interval", () => {
    const alt = range(100).map((i) => req(`${O}/api/status?_=${i}`, i * 200, i % 2 ? 10 : 250));
    expect(polled(alt).all).toBe(true);
    const stepped = range(45).map((i) => req(`${O}/api/status?_=${i}`, 100 + i * 400, i % 5 === 2 ? 450 : 10));
    expect(polled(stepped, range(9).map((s) => s * 2000)).all).toBe(true);
  });

  it("keeps a poll that a long request to its endpoint overlaps", () => {
    const poll = range(100).map((i) => req(`${O}/graphql`, 5000 + i * 100, 10));
    expect(polled([...poll, req(`${O}/graphql`, 5001, 11_000)]).net.backgroundRequests).toBeGreaterThan(0);
    // The long request starts between two of the poll's.
    expect(polled([...poll, req(`${O}/graphql`, 5050, 11_000)]).net.backgroundRequests).toBeGreaterThan(0);
  });

  it("finds a poll that fetches a follow-up page as a tick answers", () => {
    // Page 1 every second, and page 2 with page 1's cursor as soon as it answers.
    const feed = range(12).flatMap((i) => [
      req(`${O}/api/feed?cursor=0`, 5000 + i * 1000, 50),
      req(`${O}/api/feed?cursor=${i}`, 5055 + i * 1000, 50),
    ]);
    expect(polled(feed).all).toBe(true);
    // Details fetched after every other tick.
    const items = range(24).flatMap((i) => [
      req(`${O}/api/items?since=${i}`, 5000 + i * 500),
      ...(i % 2 ? [req(`${O}/api/items?ids=${i}`, 5025 + i * 500)] : []),
    ]);
    expect(polled(items).all).toBe(true);
  });

  it("keeps a poll that a click's request to its endpoint lands between", () => {
    const steps = range(6).map((s) => 6000 + s * 2000);
    const status = [
      ...range(24).map((i) => req(`${O}/api/status?t=${i}`, 5000 + i * 500)),
      ...steps.map((s) => req(`${O}/api/status?refresh=1`, s + 1025)),
    ];
    expect(polled(status, steps).all).toBe(true);
    // A GraphQL poll, and two queries at once after one of its answers.
    const gql = [
      ...range(24).map((i) => req(`${O}/graphql`, 5000 + i * 500)),
      ...steps.flatMap((s) => [req(`${O}/graphql`, s + 1025, 40), req(`${O}/graphql`, s + 1026, 40)]),
    ];
    expect(polled(gql, steps).all).toBe(true);
  });

  it("keeps a poll that one slow request to its endpoint overlaps in each step", () => {
    const steps = range(8).map((s) => s * 2000);
    // Every 500 ms, and a click's 1 s query of the same path in every 2 s step.
    for (const slow of [1000, 1500]) {
      const stats = [
        ...range(32).map((i) => req(`${O}/api/stats?range=live&t=${i}`, 50 + i * 500)),
        ...steps.map((s) => req(`${O}/api/stats?range=year`, s + 100, slow)),
      ];
      const net = buildSpanNetwork(span, stats, "127.0.0.1", [0], steps);
      expect(net.requests.filter((r) => r.url.includes("live")).every((r) => r.polled)).toBe(true);
    }
    // One of a step's five poll requests delayed past two of the next.
    const delayed = (at: number, ms: number) =>
      range(5).map((i) => req(`${O}/api/status?t=${i}`, 10_000 + i * 500, i === at ? ms : 50));
    for (const reqs of [delayed(1, 1700), delayed(0, 3000)]) {
      const net = buildSpanNetwork({ startEpochMs: 10_000, endEpochMs: 12_500 }, reqs, "127.0.0.1", [], []);
      expect(net.requests.every((r) => r.polled)).toBe(true);
      expect(net.foregroundWaves).toBe(0);
    }
  });

  it("keeps a poll whose tick a click's requests to its endpoint join", () => {
    const steps = range(8).map((s) => s * 2000);
    for (const [k, c] of [[3, 2], [2, 3], [4, 1]] as const) {
      const w = [
        ...range(32).flatMap((i) => range(k).map((j) => req(`${O}/api/w?id=${j}&t=${i}`, 50 + i * 500 + j, 30))),
        ...steps.flatMap((s) => range(c).map((j) => req(`${O}/api/w?click=${j}`, s + 552 + j, 30))),
      ];
      const net = buildSpanNetwork(span, w, "127.0.0.1", [0], steps);
      expect(net.requests.filter((r) => r.url.includes("id=")).every((r) => r.polled)).toBe(true);
    }
  });

  it("does not read a slow request and a late one chained at once as a long-poll", () => {
    // Each pair: a 1.2 s request, and a short one that ends with it; the next pair at once.
    const pairs = range(4).flatMap((i) => [
      req(`${O}/api/p?a=${i}`, i * 1205, 1200),
      req(`${O}/api/p?b=${i}`, i * 1205 + 1150, 50),
    ]);
    const net = buildSpanNetwork({ startEpochMs: 0, endEpochMs: 4820 }, pairs, "127.0.0.1", [], []);
    expect(net.requests.some((r) => r.polled)).toBe(false);
  });

  it("keeps a short poll whose response is now and then slower than two intervals", () => {
    // Every 100 ms, 40 ms each but 250 ms every 4th: 92.5 ms on average.
    const spiky = range(60).map((i) => req(`${O}/s?t=${i}`, 6000 + i * 100, i % 4 ? 40 : 250));
    const net = buildSpanNetwork(span, spiky, "127.0.0.1", [], [10_000]);
    expect(net.foregroundWaves).toBe(0);
    expect(net.backgroundRequests).toBe(20);
  });

  it("does not read pairs of pages chained back to back as a long-poll", () => {
    // Each pair takes over 1 s from its first start to its last end, but no
    // request is held open 1 s.
    const pages = (gap: number, a: number, b: number, bAt: number) => {
      let t = 20;
      return range(4).flatMap((p) => {
        const pair = [req(`${O}/api/items?p=${2 * p}`, t, a), req(`${O}/api/items?p=${2 * p + 1}`, t + bAt, b)];
        t += Math.max(a, bAt + b) + gap;
        return pair;
      });
    };
    const load = { startEpochMs: 0, endEpochMs: 8000 };
    const doc = req(`${O}/`, 0, 15);
    for (const reqs of [pages(2, 980, 990, 10), pages(2, 600, 600, 500)]) {
      const net = buildSpanNetwork(load, [doc, ...reqs], "127.0.0.1", [0]);
      expect(net.waves).toBe(5);
      expect(net.requests.some((r) => r.polled)).toBe(false);
      expect(net.foregroundWaves).toBeUndefined();
    }
  });

  it("does not read a Promise.all refetched at once as a poll", () => {
    const click = { startEpochMs: 1000, endEpochMs: 3000 };
    const loop = range(5).flatMap((i) => [req(`${O}/api/items?id=1`, 1010 + i * 22), req(`${O}/api/items?id=2`, 1010 + i * 22)]);
    const net = buildSpanNetwork(click, loop, "127.0.0.1", [0], [0, 1000]);
    expect(net.requests.some((r) => r.polled)).toBe(false);
    expect(net.foregroundWaves).toBeUndefined();
    const failed = (url: string, start: number): NetReq => ({
      url, type: "Fetch", startMono: 0, startEpochMs: start, failedEpochMs: start + 5, encoded: 0,
    });
    const retry = range(4).flatMap((i) => [failed(`${O}/api/save?a=1`, 1010 + i * 7), failed(`${O}/api/save?a=2`, 1010 + i * 7)]);
    expect(buildSpanNetwork(click, retry, "127.0.0.1", [0], [0, 1000]).requests.some((r) => r.polled)).toBe(false);
    // A single URL refetched at once is still a poll (a retry loop).
    const one = range(5).map((i) => req(`${O}/api/items?id=1`, 1010 + i * 22));
    expect(buildSpanNetwork(click, one, "127.0.0.1", [0], [0, 1000]).requests.every((r) => r.polled)).toBe(true);
  });
});

// A poll's requests pair up one by one, as each repeats the one before: a
// request of the endpoint that overlaps one of the poll's, a few fired at
// once, or a step that starts while one is still open costs the poll no
// more than the one pair it breaks.
describe("buildSpanNetwork: a poll's requests repeat one by one", () => {
  const O = "http://127.0.0.1";
  const req = (url: string, start: number, end?: number): NetReq => ({
    url, type: "Fetch", startMono: 0, startEpochMs: start, endEpochMs: end, encoded: 100,
  });
  const at = (path: string, list: Array<[string, number, number?]>) => list.map(([q, s, e]) => req(`${O}${path}${q}`, s, e));
  const polledIn = (span: { startEpochMs: number; endEpochMs: number }, reqs: NetReq[], steps: number[]) =>
    buildSpanNetwork(span, reqs, "127.0.0.1", [], steps);
  const span = { startEpochMs: 0, endEpochMs: 2000 };

  it("measures the gap from the end of the request that started last", () => {
    // ?d starts inside ?c and ends 90 ms before ?e starts: a timer between them.
    const reqs = at("/s", [["?a", 100, 150], ["?b", 400, 450], ["?c", 700, 800], ["?d", 702, 720], ["?e", 810, 850]]);
    expect(polledIn(span, reqs, [0]).requests.every((r) => r.polled)).toBe(true);
    const x = at("/api/x", [["", 0, 50], ["", 200, 250], ["", 400, 500], ["", 405, 450], ["", 520, 560]]);
    expect(polledIn({ startEpochMs: 0, endEpochMs: 1000 }, x, [0]).requests.every((r) => r.polled)).toBe(true);
  });

  it("counts a same-URL refetch next to two requests fired together", () => {
    const reqs = at("/s", [["", 100, 150], ["", 400, 450], ["", 455, 500], ["", 455, 480], ["", 800, 850]]);
    expect(polledIn(span, reqs, [0]).requests.every((r) => r.polled)).toBe(true);
    const x = at("/api/x", [["", 0, 50], ["", 200, 250], ["", 400, 500], ["", 410, 490], ["", 500, 560]]);
    expect(polledIn({ startEpochMs: 0, endEpochMs: 1000 }, x, [0]).requests.every((r) => r.polled)).toBe(true);
    // Both at once, on a GraphQL endpoint.
    const gql = at("/graphql", [["", 176, 521], ["", 521, 866], ["", 870, 1116], ["", 1037, 1067], ["", 1127, 1180]]);
    expect(polledIn({ startEpochMs: 0, endEpochMs: 1164 }, gql, [0]).requests.every((r) => r.polled)).toBe(true);
  });

  it("keeps a poll whose slow request is open as a step starts", () => {
    // The poll's last request before the step is still running as the click's starts.
    const reqs = at("/s", [["", -2000, -1900], ["", -1500, -1400], ["", -1000, -900], ["", -500, 100], ["", 50, 80]]);
    const net = polledIn({ startEpochMs: 0, endEpochMs: 400 }, reqs, [0, 400]);
    expect(net.requests.every((r) => r.polled)).toBe(true);
    expect(net.backgroundRequests).toBe(1);
    const x = at("/api/x", [["", 0, 50], ["", 200, 250], ["", 400, 450], ["", 600, 700], ["", 650, 700]]);
    const net2 = polledIn({ startEpochMs: 650, endEpochMs: 1500 }, x, []);
    expect(net2.requests.every((r) => r.polled)).toBe(true);
    expect(net2.backgroundRequests).toBe(1);
  });

  it("adds a poll's timer repeats and refetches, in a row or not", () => {
    const mixed = at("/s", [["", 100, 200], ["", 210, 250], ["?b", 300, 310], ["", 320, 400], ["", 410, 450]]);
    expect(polledIn({ startEpochMs: 0, endEpochMs: 1000 }, mixed, [0]).requests.every((r) => r.polled)).toBe(true);
    const query = at("/api/x", [["?a", 0, 50], ["?a", 200, 250], ["?b", 260, 300], ["?b", 500, 550], ["?b", 550, 600]]);
    expect(polledIn({ startEpochMs: 0, endEpochMs: 1000 }, query, [0]).requests.every((r) => r.polled)).toBe(true);
    // A request still running breaks the run, not the poll.
    const open = at("/api/x", [["", 0, 50], ["", 200, 250], ["", 250], ["", 500, 550], ["", 700, 750]]);
    expect(polledIn({ startEpochMs: 0, endEpochMs: 1000 }, open, [0]).requests.some((r) => r.polled)).toBe(true);
    const loop = at("/api/x", [["", 0, 50], ["", 50, 100], ["", 100], ["", 300, 350], ["", 350, 400]]);
    expect(polledIn({ startEpochMs: 0, endEpochMs: 1000 }, loop, [0]).requests.some((r) => r.polled)).toBe(true);
  });

  it("does not read batches of five or ten as a poll, whatever the gap between them", () => {
    const doc = req(`${O}/`, 0, 15);
    for (const size of [5, 10]) {
      for (const gap of [2, 40, 100]) {
        const batches = Array.from({ length: 4 }, (_, b) =>
          Array.from({ length: size }, (_, i) => req(`${O}/api/items?b=${b}&i=${i}`, 20 + b * (20 + gap), 40 + b * (20 + gap))),
        ).flat();
        const net = buildSpanNetwork({ startEpochMs: 0, endEpochMs: 5000 }, [doc, ...batches], "127.0.0.1", [0]);
        expect(net.requests.some((r) => r.polled)).toBe(false);
        expect(net.foregroundWaves).toBeUndefined();
      }
    }
  });
});

describe("summarizeInitiator", () => {
  it("keeps the issuing frame's script, 1-based line, function and async parent", () => {
    expect(
      summarizeInitiator({
        type: "script",
        stack: {
          callFrames: [{ functionName: "load", url: "https://a.test/app.js", lineNumber: 1 }],
          parent: { description: "await" },
        },
      }),
    ).toEqual({ type: "script", frame: "load  /app.js:2", url: "https://a.test/app.js", line: 2, fn: "load", async: "await" });
  });
  it("keeps the document or stylesheet that named a parser-found request", () => {
    expect(summarizeInitiator({ type: "parser", url: "https://a.test/a.css" })).toEqual({
      type: "parser",
      frame: "/a.css",
      url: "https://a.test/a.css",
    });
  });
});

describe("buildSpanNetwork waterfall", () => {
  const T = 1_700_000_000_000;
  const at = (path: string, type: string, start: number, end: number, initiator?: NetReq["initiator"]): NetReq => ({
    url: `https://a.test${path}`,
    type,
    startMono: start / 1000,
    startEpochMs: T + start,
    endEpochMs: T + end,
    ...(initiator ? { initiator } : {}),
  });
  const load = (line: number) => ({ type: "script", url: "https://a.test/", line, fn: "load" });

  it("carries the critical path, from the span start, and the advice for a serial loop", () => {
    const reqs = [
      at("/", "Document", 10, 11, { type: "other" }),
      at("/api/a", "Fetch", 14, 97, load(2)),
      at("/api/b", "Fetch", 97, 180, load(2)),
      at("/api/c", "Fetch", 180, 263, load(2)),
    ];
    const n = buildSpanNetwork({ startEpochMs: T, endEpochMs: T + 300 }, reqs, "a.test");
    expect(n.waterfall?.depth).toBe(4);
    expect(n.waterfall?.criticalMs).toBe(253);
    expect(n.waterfall?.path.map((p) => [p.url, p.edge, p.startOffsetMs])).toEqual([
      ["https://a.test/", undefined, 10],
      ["https://a.test/api/a", "script", 14],
      ["https://a.test/api/b", "await", 97],
      ["https://a.test/api/c", "await", 180],
    ]);
    expect(n.waterfall?.advice).toEqual([
      {
        kind: "parallelize",
        urls: ["https://a.test/api/a", "https://a.test/api/b", "https://a.test/api/c"],
        site: "load  /:2",
        estimatedMs: 166,
      },
    ]);
  });

  it("leaves the waterfall out when nothing waited for anything", () => {
    const reqs = [at("/api/a", "Fetch", 5, 50, load(1)), at("/api/b", "Fetch", 5, 60, load(1))];
    const n = buildSpanNetwork({ startEpochMs: T, endEpochMs: T + 100 }, reqs, "a.test");
    expect(n.waterfall).toBeUndefined();
  });
});
