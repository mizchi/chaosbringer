import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect } from "@playwright/test";
import { chromium, type Browser } from "playwright";
import { startSession, logSummary, type PerfReport, type SessionOptions } from "../src/core";

// The waterfall graph against one page per waterfall shape (the shapes table
// of examples/perf-patterns): awaited fetches in a loop and in a chain, a
// list then its items, module imports down to a fetch, and an @import chain
// down to a font. Each answer waits HOP_MS, so a serial link costs one hop.

const HOP_MS = 80;
const PARTS = ["profile", "settings", "notifications", "stats"];
const done = `document.title = "ready"`;
const page = (body: string, head = "") =>
  `<!doctype html><html><head><meta charset=utf-8><link rel="icon" href="data:,">${head}</head><body><h1>x</h1>${body}</body></html>`;

const pages: Record<string, string> = {
  "/loop": page(`<script>
async function load() { const out = {}; for (const p of ${JSON.stringify(PARTS)}) { out[p] = await (await fetch("/api/" + p)).json(); } return out; }
load().then(() => { ${done} });</script>`),
  "/together": page(`<script>
async function load() { return Promise.all(${JSON.stringify(PARTS)}.map(async (p) => (await fetch("/api/" + p)).json())); }
load().then(() => { ${done} });</script>`),
  "/chain": page(`<script>
async function load() {
  const c = await (await fetch("/api/config")).json();
  const s = await (await fetch("/api/session?tenant=" + c.tenant)).json();
  return (await fetch("/api/dashboard?token=" + s.token)).json();
}
load().then(() => { ${done} });</script>`),
  "/list": page(`<script>
async function load() {
  const list = await (await fetch("/api/list")).json();
  return Promise.all(list.ids.map((id) => fetch("/api/item/" + id).then((r) => r.json())));
}
load().then(() => { ${done} });</script>`),
  "/modules": page(`<script type="module" src="/js/entry.js"></script>`),
  "/styles": page(`<p>styled</p>`, `<link rel="stylesheet" href="/css/a.css">`),
};
const assets: Record<string, [string, string]> = {
  "/js/entry.js": ["text/javascript", `import { boot } from "/js/dep.js"; boot();`],
  "/js/dep.js": ["text/javascript", `export async function boot() { const m = await import("/js/lazy.js"); await m.run(); ${done}; }`],
  "/js/lazy.js": ["text/javascript", `export async function run() { await (await fetch("/api/data")).json(); }`],
  "/css/a.css": ["text/css", `@import "/css/b.css";`],
  "/css/b.css": ["text/css", `@font-face { font-family: x; src: url(/font/x.woff2) } p { font-family: x }`],
  "/font/x.woff2": ["font/woff2", "x"],
};
const apiBody = (path: string): unknown =>
  path === "/api/config" ? { tenant: "acme" } : path === "/api/session" ? { token: "t-1" } : path === "/api/list" ? { ids: [1, 2, 3] } : { ok: true };

let server: http.Server;
let port = 0;
const origin = () => `http://127.0.0.1:${port}`;

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    if (pages[path]) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(pages[path]);
    }
    setTimeout(() => {
      const asset = assets[path];
      res.writeHead(200, {
        "content-type": asset ? asset[0] : "application/json",
        "cache-control": "no-store",
      });
      res.end(asset ? asset[1] : JSON.stringify(apiBody(path)));
    }, HOP_MS);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
});

test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

let browser: Browser;
test.beforeAll(async () => {
  browser = await chromium.launch();
});
test.afterAll(async () => {
  await browser.close();
});

async function measure(path: string, opts: SessionOptions = {}): Promise<PerfReport> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const client = await context.newCDPSession(page);
  const session = await startSession(page, client, opts);
  await session.controller.measure(
    "load",
    async () => {
      await page.goto(origin() + path);
      if (path === "/styles") await page.waitForLoadState("load");
      else await expect(page).toHaveTitle("ready", { timeout: 15_000 });
    },
    { settle: (p) => p.waitForLoadState("networkidle") },
  );
  const { report } = await session.finish("waterfall");
  await context.close();
  return report;
}

function summaryOf(report: PerfReport): string {
  const lines: string[] = [];
  const log = console.log;
  console.log = (s?: unknown) => void lines.push(String(s));
  try {
    logSummary(report);
  } finally {
    console.log = log;
  }
  // oxlint-disable-next-line no-control-regex -- ESC is what the palette emits
  return lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
}

const waterfallOf = async (path: string) => (await measure(path)).spans.find((s) => s.name === "load")!.network.waterfall;
const u = (path: string) => origin() + path;

test("a loop of awaited fetches: parallelize, at the awaiting line, saving about three hops", async () => {
  const report = await measure("/loop");
  const wf = report.spans.find((s) => s.name === "load")!.network.waterfall!;
  expect(wf.depth).toBe(5);
  expect(wf.advice).toHaveLength(1);
  expect(wf.advice[0]).toMatchObject({
    kind: "parallelize",
    urls: PARTS.map((p) => u(`/api/${p}`)),
    site: "load  /loop:2",
  });
  expect(wf.advice[0].estimatedMs).toBeGreaterThanOrEqual(3 * HOP_MS * 0.8);
  const summary = summaryOf(report);
  expect(summary).toContain("↳ chain  depth=5");
  expect(summary).toMatch(/⇢ parallelize {2}−[\d.]+ms \(est\.\) {2}4 reqs {2}load {2}\/loop:2/);
});

test("the same requests sent together: no waterfall to report", async () => {
  expect(await waterfallOf("/together")).toBeUndefined();
});

test("a chain whose links need the answer before: a serial chain over its lines", async () => {
  const wf = (await waterfallOf("/chain"))!;
  expect(wf.advice.map((a) => [a.kind, a.site, a.dependent])).toEqual([["serial-chain", "load  /chain:3-5", true]]);
});

test("without reading answers, a chain over separate lines is not called dependent", async () => {
  const wf = (await measure("/chain", { responseValues: false })).spans.find((s) => s.name === "load")!.network.waterfall!;
  expect(wf.advice.map((a) => [a.kind, a.dependent])).toEqual([["serial-chain", undefined]]);
});

test("a list then its items: batch the items", async () => {
  const wf = (await waterfallOf("/list"))!;
  expect(wf.advice).toHaveLength(1);
  expect(wf.advice[0]).toMatchObject({ kind: "batch", urls: [1, 2, 3].map((id) => u(`/api/item/${id}`)) });
  expect(wf.advice[0].estimatedMs).toBeGreaterThanOrEqual(HOP_MS * 0.8);
});

test("module imports down to a fetch: preload what the modules found", async () => {
  const wf = (await waterfallOf("/modules"))!;
  expect(wf.path.map((n) => [n.url, n.edge])).toEqual([
    [u("/modules"), undefined],
    [u("/js/entry.js"), "parser"],
    [u("/js/dep.js"), "script"],
    [u("/js/lazy.js"), "script"],
    [u("/api/data"), "script"],
  ]);
  expect(wf.advice).toHaveLength(1);
  expect(wf.advice[0]).toMatchObject({ kind: "preload", urls: ["/js/dep.js", "/js/lazy.js", "/api/data"].map(u) });
  expect(wf.advice[0].estimatedMs).toBeGreaterThanOrEqual(3 * HOP_MS * 0.8);
});

test("@import down to a font: preload the stylesheet and the font", async () => {
  const wf = (await waterfallOf("/styles"))!;
  expect(wf.advice).toHaveLength(1);
  expect(wf.advice[0]).toMatchObject({ kind: "preload", urls: ["/css/b.css", "/font/x.woff2"].map(u) });
});
