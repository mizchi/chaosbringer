import { describe, expect, it } from "vitest";
import type { Initiator, NetReq } from "./network";
import { buildWaterfall, jsonValueHashes, valueHashes } from "./waterfall";

// Timings and initiators recorded from Chromium (CDP, no async stacks) on the
// six waterfall shapes; see the shapes table in examples/perf-patterns.
const O = "http://127.0.0.1:4000";
const T0 = 1_700_000_000_000;
const u = (path: string) => O + path;

function req(
  path: string,
  type: string,
  start: number,
  end: number | undefined,
  initiator: Initiator,
): NetReq {
  return {
    url: O + path,
    type,
    startMono: start / 1000,
    startEpochMs: T0 + start,
    ...(end !== undefined ? { endEpochMs: T0 + end } : {}),
    initiator,
  };
}
const doc = (path: string, end = 1) => req(path, "Document", 0, end, { type: "other" });
const script = (path: string, line: number, fn: string): Initiator => ({
  type: "script",
  url: O + path,
  line,
  fn,
});
const parser = (path: string, line?: number): Initiator => ({
  type: "parser",
  url: O + path,
  ...(line !== undefined ? { line } : {}),
});

describe("buildWaterfall: awaited fetches", () => {
  const PARTS = ["profile", "settings", "notifications", "stats"];

  it("proposes parallelizing a loop that awaits independent requests", () => {
    const reqs = [
      doc("/wf"),
      ...PARTS.map((p, i) => req(`/api/${p}`, "Fetch", 4 + i * 83, 87 + i * 83, script("/wf", 2, "load"))),
    ];
    const g = buildWaterfall(reqs);
    expect(g.depth).toBe(5);
    expect(g.criticalPath.map((i) => g.nodes[i].url)).toEqual(["/wf", ...PARTS.map((p) => `/api/${p}`)].map(u));
    expect(g.advice).toHaveLength(1);
    const a = g.advice[0];
    expect(a.kind).toBe("parallelize");
    expect(a.site).toBe("load  /wf:2");
    expect(a.urls).toEqual(PARTS.map((p) => u(`/api/${p}`)));
    // 4 serial round trips (to 336 ms) become one (to 87 ms).
    expect(a.estimatedMs).toBe(249);
  });

  it("has nothing to propose when the requests already run together", () => {
    const reqs = [
      doc("/all"),
      ...PARTS.map((p) => req(`/api/${p}`, "Fetch", 4, 87, script("/all", 2, "(anonymous)"))),
    ];
    const g = buildWaterfall(reqs);
    expect(g.depth).toBe(2);
    expect(g.advice).toEqual([]);
  });

  it("calls a chain of awaits from different lines a serial chain, not a loop", () => {
    const reqs = [
      doc("/chain"),
      req("/api/config", "Fetch", 4, 86, script("/chain", 2, "load")),
      req("/api/session?tenant=acme", "Fetch", 86, 168, script("/chain", 3, "load")),
      req("/api/dashboard?token=t-acme-1", "Fetch", 169, 251, script("/chain", 4, "load")),
    ];
    const g = buildWaterfall(reqs);
    expect(g.advice.map((a) => a.kind)).toEqual(["serial-chain"]);
    expect(g.advice[0].site).toBe("load  /chain:2-4");
    expect(g.advice[0].estimatedMs).toBe(165);
  });

  it("proposes batching items fetched from a list response", () => {
    const reqs = [
      doc("/nplus1"),
      req("/api/list", "Fetch", 4, 87, script("/nplus1", 2, "load")),
      ...[1, 2, 3].map((id) => req(`/api/item/${id}`, "Fetch", 87, 170, script("/nplus1", 3, "(anonymous)"))),
    ];
    const g = buildWaterfall(reqs);
    expect(g.advice).toHaveLength(1);
    expect(g.advice[0]).toMatchObject({
      kind: "batch",
      site: "(anonymous)  /nplus1:3",
      urls: ["/api/item/1", "/api/item/2", "/api/item/3"].map(u),
      estimatedMs: 83,
    });
  });

  it("proposes batching many items even when they are quick: the saving is in requests", () => {
    const reqs = [
      doc("/fast"),
      req("/api/list", "Fetch", 4, 6, script("/fast", 2, "load")),
      ...[1, 2, 3].map((id) => req(`/api/item/${id}`, "Fetch", 6, 9, script("/fast", 3, "(anonymous)"))),
    ];
    const g = buildWaterfall(reqs);
    expect(g.advice.map((a) => [a.kind, a.urls.length, a.estimatedMs])).toEqual([["batch", 3, 3]]);
  });

  it("does not call requests from different lines after one response a batch", () => {
    const reqs = [
      doc("/two"),
      req("/api/config", "Fetch", 4, 86, script("/two", 2, "load")),
      req("/api/user", "Fetch", 86, 168, script("/two", 3, "load")),
      req("/api/feed", "Fetch", 86, 250, script("/two", 4, "load")),
    ];
    const g = buildWaterfall(reqs);
    expect(g.advice.map((a) => a.kind)).not.toContain("batch");
  });

  it("does not link a request to one that ended just before it in another script", () => {
    const reqs = [
      doc("/x"),
      req("/api/a", "Fetch", 4, 80, script("/a.js", 1, "a")),
      req("/api/b", "Fetch", 82, 160, script("/b.js", 1, "b")),
    ];
    const g = buildWaterfall(reqs);
    const b = g.nodes.find((n) => n.url === u("/api/b"))!;
    expect(b.edge).not.toBe("await");
    expect(g.advice).toEqual([]);
  });
});

describe("buildWaterfall: resources found by other resources", () => {
  it("follows module imports to the data fetch and proposes preloading them", () => {
    const reqs = [
      doc("/mod"),
      req("/js/entry.js", "Script", 3, 44, parser("/mod", 1)),
      // a static import: CDP names the importing module as the initiator url
      req("/js/dep.js", "Script", 44, 86, { type: "script", url: O + "/js/entry.js", line: 1 }),
      req("/js/lazy.js", "Script", 86, 130, script("/js/dep.js", 1, "boot")),
      req("/api/data", "Fetch", 130, 210, script("/js/lazy.js", 1, "run")),
    ];
    const g = buildWaterfall(reqs);
    const short = (x?: string) => x?.slice(O.length);
    const edges = g.nodes.map((n) => [short(n.url), n.edge, n.parent === undefined ? undefined : short(g.nodes[n.parent].url)]);
    expect(edges).toEqual([
      ["/mod", undefined, undefined],
      ["/js/entry.js", "parser", "/mod"],
      ["/js/dep.js", "script", "/js/entry.js"],
      ["/js/lazy.js", "script", "/js/dep.js"],
      ["/api/data", "script", "/js/lazy.js"],
    ]);
    expect(g.advice).toHaveLength(1);
    expect(g.advice[0]).toMatchObject({
      kind: "preload",
      urls: ["/js/dep.js", "/js/lazy.js", "/api/data"].map(u),
    });
    // all three start with entry.js: the longest of them (80 ms) ends at 1 + 80 + 2.
    expect(g.advice[0].estimatedMs).toBe(127);
  });

  it("proposes naming @import-ed stylesheets and fonts in the HTML", () => {
    const reqs = [
      doc("/css"),
      req("/css/a.css", "Stylesheet", 3, 45, parser("/css", 1)),
      req("/css/b.css", "Stylesheet", 46, 88, parser("/css/a.css", 1)),
      req("/font/x.woff2", "Font", 89, 131, parser("/css/b.css")),
    ];
    const g = buildWaterfall(reqs);
    expect(g.depth).toBe(4);
    expect(g.advice).toHaveLength(1);
    expect(g.advice[0]).toMatchObject({ kind: "preload", urls: ["/css/b.css", "/font/x.woff2"].map(u) });
    expect(g.advice[0].estimatedMs).toBe(86);
  });

  it("does not propose preloading a report the page sends (no answer body)", () => {
    const reqs = [
      doc("/a"),
      req("/analytics.js", "Script", 3, 210, parser("/a", 1)),
      { ...req("/collect?e=pageview", "Fetch", 213, 416, script("/analytics.js", 1, "(anonymous)")), status: 204 },
      req("/ping", "Ping", 213, 300, script("/analytics.js", 2, "(anonymous)")),
    ];
    expect(buildWaterfall(reqs).advice).toEqual([]);
  });

  it("keeps a request with no response in the graph without inventing its end", () => {
    const reqs = [doc("/p"), req("/api/hang", "Fetch", 4, undefined, script("/p", 1, "go"))];
    const g = buildWaterfall(reqs);
    expect(g.nodes[1]).toMatchObject({ url: u("/api/hang"), unfinished: true });
    expect(g.criticalMs).toBe(4);
  });
});

describe("buildWaterfall: data flow between awaited requests", () => {
  it("calls a chain dependent when a later URL carries a value only the earlier answer had", () => {
    const reqs = [
      doc("/chain"),
      { ...req("/api/config", "Fetch", 4, 86, script("/chain", 2, "load")), responseValueHashes: valueHashes(["acme"]) },
      { ...req("/api/session?tenant=acme", "Fetch", 86, 168, script("/chain", 3, "load")), responseValueHashes: valueHashes(["t-1"]) },
      req("/api/dashboard?token=t-1", "Fetch", 169, 251, script("/chain", 4, "load")),
    ];
    const g = buildWaterfall(reqs);
    expect(g.advice.map((a) => [a.kind, a.dependent])).toEqual([["serial-chain", true]]);
  });

  it("proposes parallelizing awaits on separate lines when no later URL uses an earlier answer", () => {
    // every call already knows "me": it is in the first request's own URL
    const reqs = [
      doc("/acct"),
      { ...req("/api/user?id=me", "Fetch", 4, 86, script("/acct", 2, "load")), responseValueHashes: valueHashes(["me", "Ann"]) },
      { ...req("/api/orders?user=me", "Fetch", 86, 168, script("/acct", 3, "load")), responseValueHashes: valueHashes(["me"]) },
      req("/api/recs?user=me", "Fetch", 169, 251, script("/acct", 4, "load")),
    ];
    const g = buildWaterfall(reqs);
    expect(g.advice.map((a) => [a.kind, a.site])).toEqual([["parallelize", "load  /acct:2-4"]]);
  });

  it("calls a chain dependent when a later URL carries a value from any earlier answer, not only the last", () => {
    const reqs = [
      doc("/cfg"),
      { ...req("/api/config", "Fetch", 4, 86, script("/cfg", 2, "load")), responseValueHashes: valueHashes(["acme"]) },
      { ...req("/api/health", "Fetch", 86, 168, script("/cfg", 3, "load")), responseValueHashes: valueHashes([]) },
      req("/api/data?tenant=acme", "Fetch", 169, 251, script("/cfg", 4, "load")),
    ];
    const g = buildWaterfall(reqs);
    expect(g.advice.map((a) => [a.kind, a.dependent])).toEqual([["serial-chain", true]]);
  });
});

describe("jsonValueHashes", () => {
  it("reads every string and number leaf of a small answer", () => {
    expect(jsonValueHashes(JSON.stringify({ tenant: "acme", n: [42] }))).toEqual(valueHashes(["acme", "42"]));
  });

  it("gives no hashes (answer unread) when the leaf cap stops the walk before every value", () => {
    const body = JSON.stringify({ tenant: "acme", padding: Array(1000).fill(0) });
    expect(jsonValueHashes(body)).toBeUndefined();
  });
});

describe("buildWaterfall: what a replay has to move together", () => {
  it("preloads every module the same module imported, not only the slowest", () => {
    const reqs = [
      doc("/m"),
      req("/js/main.js", "Script", 3, 60, parser("/m", 1)),
      ...[1, 2, 3].map((i) => req(`/js/w${i}.js`, "Script", 61, 61 + 100 * i, { type: "script", url: O + "/js/main.js", line: 1 })),
    ];
    const g = buildWaterfall(reqs);
    expect(g.advice).toHaveLength(1);
    expect(g.advice[0]).toMatchObject({ kind: "preload", urls: ["/js/w1.js", "/js/w2.js", "/js/w3.js"].map(u) });
    // all three start with main.js (at 3): the last ends at 303 instead of 361
    expect(g.advice[0].estimatedMs).toBe(58);
  });

  it("in a step with no document, proposes starting a fetch beside the import that sends it", () => {
    const reqs = [
      req("/js/reports.js", "Script", 2, 90, script("/", 10, "open")),
      req("/api/reports", "Fetch", 92, 180, script("/js/reports.js", 3, "render")),
    ];
    const g = buildWaterfall(reqs);
    expect(g.advice).toHaveLength(1);
    expect(g.advice[0]).toMatchObject({ kind: "start-with-import", urls: [u("/api/reports")], site: "render  /js/reports.js:3" });
    expect(g.advice[0].estimatedMs).toBe(90);
  });
});
