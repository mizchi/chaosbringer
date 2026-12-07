import http from "node:http";
import type { AddressInfo } from "node:net";
import { deflateSync } from "node:zlib";
import { test, expect } from "@playwright/test";
import { chromium, type Browser, type Page } from "playwright";
import { startSession, logSummary, type PerfReport } from "../src/core";

// Per-request CDP detail (#240) against a node:http server: HTTP/1.1, so
// Chromium's 6-connections-per-host limit applies; a Server-Timing API; and
// an in-viewport hero image, which Chromium requests below High priority.

const SLOW_MS = 400;
const PARALLEL = 8; // > 6: the 7th and 8th wait for a connection
/**
 * A noise PNG: incompressible, so Chromium's LCP never skips it as low-entropy
 * (a solid-colour SVG is under the ~0.05 bits-per-pixel cut). Verbatim from
 * examples/paint-wait.spec.ts.
 */
function noisePng(size: number): Buffer {
  let s = 3;
  const rand = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) & 0xff;
  };
  const row = size * 3 + 1;
  const raw = Buffer.alloc(row * size);
  for (let y = 0; y < size; y++) for (let x = 1; x < row; x++) raw[y * row + x] = rand();
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    let c = 0xffffffff;
    for (const b of td) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE((c ^ 0xffffffff) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const HERO = noisePng(400);
const NO_STORE = { "cache-control": "no-store" };

let server: http.Server;
let port = 0;
const origin = () => `http://127.0.0.1:${port}`;

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    const html = (body: string) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...NO_STORE });
      res.end(`<!doctype html><meta charset=utf-8>${body}`);
    };
    const fanout = (n: number, prefix: string) =>
      `<script>Promise.all(Array.from({ length: ${n} }, (_, i) => fetch("${prefix}" + i).then((r) => r.text()))).then(() => { document.title = "ready"; });</script>`;
    if (path === "/")
      return html(
        `<img src="/hero.png" width="800" height="500" alt="">` +
          `<script>Promise.all(Array.from({ length: ${PARALLEL} }, (_, i) => fetch("/slow/" + i).then((r) => r.text())))` +
          `.then(() => fetch("/api/data")).then((r) => r.text()).then(() => { document.title = "ready"; });</script>`,
      );
    if (path.startsWith("/fanout/")) return html(`<p>fanout</p>${fanout(Number(path.split("/")[2]), "/slow/")}`);
    if (path === "/held") return html(`<p>held</p>${fanout(2, "/held/")}`);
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
  expect(f.connectionQueued![0]).toMatchObject({ origin: origin(), protocol: "http/1.1" });
  expect(f.connectionQueued![0]!.inFlight).toBeGreaterThanOrEqual(6);
  expect(f.connectionQueued![0]!.queueMs).toBeGreaterThan(SLOW_MS / 2);
  // (c)
  expect(f.serverTime?.[0]).toMatchObject({ url: `${origin()}/api/data` });

  // (a) the hero is the LCP and Chromium requests images below High
  const hero = reqs.find((r) => r.url === `${origin()}/hero.png`)!;
  expect(["VeryLow", "Low", "Medium"]).toContain(hero.priority?.initial);
  expect(report.vitals.LCP?.attribution.url).toBe(`${origin()}/hero.png`);
  expect(f.lcpLowPriority?.url).toBe(`${origin()}/hero.png`);

  const out = summaryOf(report);
  expect(out).toContain("request findings");
  expect(out).toMatch(/queued [\d.]+ms on http\/1\.1 behind \d+ in-flight requests to http:\/\/127\.0\.0\.1:\d+/);
  expect(out).toMatch(/server \/api\/data [\d.]+ms.*db=120ms \(query\), render=30ms/);
  expect(out).toMatch(/lcp image requested at (VeryLow|Low|Medium) priority/);
});

test("does not report connection queueing for 3-5 parallel localhost requests", async () => {
  for (const n of [3, 4, 5]) {
    const report = await measure(`http://localhost:${port}/fanout/${n}`);
    expect(report.spans[0]!.network.requests.filter((r) => r.url.includes("/slow/"))).toHaveLength(n);
    expect(report.networkFindings?.connectionQueued).toBeUndefined();
  }
});

test("does not report connection queueing for a route-delayed continue() with 2 parallel requests", async () => {
  const report = await measure(`${origin()}/held`, async (page) => {
    await page.route("**/held/*", async (route) => {
      await new Promise((r) => setTimeout(r, SLOW_MS));
      await route.continue();
    });
  });
  expect(report.spans[0]!.network.requests.filter((r) => r.url.includes("/held/"))).toHaveLength(2);
  expect(report.networkFindings?.connectionQueued).toBeUndefined();
});
