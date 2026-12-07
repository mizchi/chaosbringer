import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect } from "@playwright/test";
import { chromium, type Browser, type Page } from "playwright";
import { startSession, logSummary, type PerfReport } from "../src/core";
import { noisePng } from "./noise-png";

// Per-request CDP detail (#240) against a node:http server: HTTP/1.1, so
// Chromium's 6-connections-per-host limit applies; a Server-Timing API; and
// an in-viewport hero image, which Chromium requests below High priority.

const SLOW_MS = 400;
const PARALLEL = 8; // > 6: the 7th and 8th wait for a connection
const HERO = noisePng(400);
const NO_STORE = { "cache-control": "no-store" };

let server: http.Server;
let port = 0;
const origin = () => `http://127.0.0.1:${port}`;
const fanout = (n: number, prefix: string, then = "") =>
  `<script>Promise.all(Array.from({ length: ${n} }, (_, i) => fetch("${prefix}" + i).then((r) => r.text())))${then}.then(() => { document.title = "ready"; });</script>`;

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    const html = (body: string) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...NO_STORE });
      res.end(`<!doctype html><meta charset=utf-8>${body}`);
    };
    if (path === "/")
      return html(
        `<img src="/hero.png" width="800" height="500" alt="">` +
          fanout(PARALLEL, "/slow/", `.then(() => fetch("/api/data")).then((r) => r.text())`),
      );
    if (path.startsWith("/fanout/")) return html(`<p>fanout</p>${fanout(Number(path.split("/")[2]), "/slow/")}`);
    if (path === "/held")
      return html(`<p>held</p><script>
        const held = fetch("/held/probe").then((r) => r.text());
        const pool = Promise.all(Array.from({ length: 6 }, (_, i) => fetch("/slow/" + i).then((r) => r.text())));
        pool.then(() => { document.documentElement.dataset.poolDrained = "true"; });
        Promise.all([held, pool]).then(() => { document.title = "ready"; });
      </script>`);
    if (path === "/hero.png") {
      res.writeHead(200, { "content-type": "image/png", ...NO_STORE });
      return res.end(HERO);
    }
    if (path.startsWith("/slow/")) {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/plain", ...NO_STORE });
        res.end("ok");
      }, SLOW_MS);
      return;
    }
    if (path.startsWith("/held/")) {
      res.writeHead(200, { "content-type": "text/plain", ...NO_STORE });
      return res.end("ok");
    }
    if (path === "/api/data") {
      setTimeout(() => {
        // two header lines: CDP joins them with "\n"
        res.setHeader("server-timing", ['db;dur=120;desc="query"', "render;dur=30"]);
        res.writeHead(200, { "content-type": "application/json", ...NO_STORE });
        res.end("{}");
      }, 160);
      return;
    }
    res.writeHead(404);
    res.end();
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

async function measure(url: string, before?: (page: Page) => Promise<void>): Promise<PerfReport> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await before?.(page);
  const client = await context.newCDPSession(page);
  const session = await startSession(page, client, {});
  await session.controller.measure(
    "load",
    async () => {
      await page.goto(url);
      await expect(page).toHaveTitle("ready", { timeout: 15_000 });
    },
    { settle: (p) => p.waitForLoadState("networkidle") },
  );
  const { report } = await session.finish("request-timing");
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

test("reports per-request timing, priority, protocol and Server-Timing, with findings", async () => {
  const report = await measure(`${origin()}/`);
  const reqs = report.spans[0]!.network.requests;

  const slow = reqs.filter((r) => new URL(r.url).pathname.startsWith("/slow/"));
  expect(slow).toHaveLength(PARALLEL);
  for (const r of slow) {
    expect(r.protocol).toBe("http/1.1");
    expect(r.priority?.initial).toBeTruthy();
    expect(r.timing?.queueMs).toBeGreaterThanOrEqual(0);
    expect(r.timing?.waitMs).toBeGreaterThanOrEqual(SLOW_MS - 50);
  }

  const api = reqs.find((r) => r.url === `${origin()}/api/data`)!;
  expect(api.serverTiming).toEqual([
    { name: "db", durationMs: 120, description: "query" },
    { name: "render", durationMs: 30 },
  ]);

  const f = report.networkFindings!;
  // (b) the requests past the 6th waited for a connection
  expect(f.connectionQueued?.length).toBeGreaterThanOrEqual(1);
  expect(f.connectionQueued![0]).toMatchObject({ span: report.spans[0]!.name, origin: origin(), protocol: "http/1.1" });
  expect(f.connectionQueued![0]!.inFlight).toBeGreaterThanOrEqual(6);
  expect(f.connectionQueued![0]!.queueMs).toBeGreaterThan(SLOW_MS / 2);
  // (c)
  expect(f.serverTime?.[0]).toMatchObject({ url: `${origin()}/api/data`, span: report.spans[0]!.name });

  // (a) the hero is the LCP and Chromium requests images below High
  const hero = reqs.find((r) => r.url === `${origin()}/hero.png`)!;
  expect(["VeryLow", "Low", "Medium"]).toContain(hero.priority?.initial);
  expect(report.vitals.LCP?.attribution.url).toBe(`${origin()}/hero.png`);
  expect(f.lcpLowPriority?.url).toBe(`${origin()}/hero.png`);

  const out = summaryOf(report);
  expect(out).toContain("request findings");
  expect(out).toMatch(/queued [\d.]+ms on http\/1\.1 behind \d+ in-flight requests to http:\/\/127\.0\.0\.1:\d+/);
  expect(out).toMatch(/server-timing \/api\/data [\d.]+ms total.*db=120ms \(query\), render=30ms/);
  expect(out).toMatch(/lcp image requested at (VeryLow|Low|Medium) priority/);
});

test("does not report connection queueing for 3-5 parallel localhost requests", async () => {
  for (const n of [3, 4, 5]) {
    const report = await measure(`http://localhost:${port}/fanout/${n}`);
    expect(report.spans[0]!.network.requests.filter((r) => r.url.includes("/slow/"))).toHaveLength(n);
    expect(report.networkFindings?.connectionQueued).toBeUndefined();
  }
});

test("does not report connection queueing when a route hold outlasts a full pool", async () => {
  const report = await measure(`${origin()}/held`, async (page) => {
    await page.route("**/held/*", async (route) => {
      await page.waitForFunction(() => document.documentElement.dataset.poolDrained === "true");
      await route.continue();
    });
  });
  const requests = report.spans[0]!.network.requests;
  expect(requests.filter((r) => r.url.startsWith(`${origin()}/slow/`))).toHaveLength(6);
  const held = requests.find((r) => r.url === `${origin()}/held/probe`);
  expect(held?.timing?.queueMs).toBeGreaterThan(SLOW_MS / 2);
  expect(report.networkFindings?.connectionQueued).toBeUndefined();
});
