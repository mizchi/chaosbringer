import http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { test, expect } from "@playwright/test";
import { chromium, type Browser } from "playwright";
import { startSession, logSummary, type PerfReport } from "../src/core";

// The network audit against a node:http server that delivers each file the
// way the advice is about: an uncompressed script with no cache lifetime, a
// redirected stylesheet, an API that waits before its first byte, and their
// well-served counterparts.

const WAIT_MS = 700;
const YEAR = { "cache-control": "public, max-age=31536000, immutable" };
const BUNDLE = `window.__x = [${Array.from({ length: 3000 }, (_, i) => i).join(",")}];`;

let server: http.Server;
let port = 0;
const origin = () => `http://127.0.0.1:${port}`;

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    if (path === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
      return res.end(
        `<!doctype html><meta charset=utf-8><link rel=stylesheet href="/old.css">` +
          `<script src="/plain.js"></script><script src="/good.js"></script>` +
          `<script>fetch("/api").then((r) => r.text()).then(() => { document.title = "ready"; });</script>`,
      );
    }
    if (path === "/plain.js") {
      res.writeHead(200, { "content-type": "application/javascript" });
      return res.end(BUNDLE);
    }
    if (path === "/good.js") {
      res.writeHead(200, { "content-type": "application/javascript", "content-encoding": "gzip", ...YEAR });
      return res.end(gzipSync(BUNDLE));
    }
    if (path === "/old.css") {
      res.writeHead(301, { location: "/new.css" });
      return res.end();
    }
    if (path === "/new.css") {
      res.writeHead(200, { "content-type": "text/css", ...YEAR });
      return res.end("body { margin: 0 }");
    }
    if (path === "/api") {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end("{}");
      }, WAIT_MS);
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

async function measure(url: string): Promise<PerfReport> {
  const context = await browser.newContext();
  const page = await context.newPage();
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
  const { report } = await session.finish("network-audit");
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

test("advises on what the server delivered badly, and not on what it delivered well", async () => {
  const report = await measure(`${origin()}/`);
  const audit = report.networkAudit!;
  const advice = (kind: string) => audit.advice.find((a) => a.kind === kind);

  expect(advice("compression")?.urls).toEqual([`${origin()}/plain.js`]);
  expect(advice("cache-policy")?.urls).toEqual([`${origin()}/plain.js`]);
  expect(advice("redirect")).toMatchObject({ requestCount: 1, urls: [`${origin()}/old.css`] });
  const wait = advice("server-wait")!;
  expect(wait.urls).toEqual([`${origin()}/api`]);
  expect(wait.ms).toBeGreaterThanOrEqual(WAIT_MS - 50);

  const own = audit.origins.find((o) => o.origin === origin())!;
  expect(own.protocols).toEqual(["http/1.1"]);
  expect(own.connections).toBeGreaterThanOrEqual(1);

  const summary = summaryOf(report);
  expect(summary).toContain("network advice");
  expect(summary).toMatch(/server-wait +http:\/\/127\.0\.0\.1:\d+  [\d.]+ms [\d.]+KB  1 req  \/api/);
});
