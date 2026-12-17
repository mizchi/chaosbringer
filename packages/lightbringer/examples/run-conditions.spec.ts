import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test, expect } from "@playwright/test";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { startSession, type PerfReport, type SessionOptions } from "../src/core";

// Run conditions (#239): the HTTP cache (cold / disabled, and the CLI's warm
// run) and packet loss, against a node:http server whose page and script may be
// cached for 10 minutes.

const CLI = path.join(import.meta.dirname, "../dist/cli.js");
const LATENCY_MS = 150;

let server: http.Server;
let origin = "";
test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const cacheable = { "cache-control": "max-age=600" };
    if (req.url === "/app.js") {
      res.writeHead(200, { "content-type": "text/javascript", ...cacheable });
      return res.end(`document.title = "ready";`);
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...cacheable });
    res.end(`<!doctype html><meta charset=utf-8><title>loading</title><script src="/app.js"></script>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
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

/** Measure one load of the page in `context`, which may hold it in its cache already. */
async function measureLoad(context: BrowserContext, opts: SessionOptions): Promise<PerfReport> {
  const page = await context.newPage();
  const client = await context.newCDPSession(page);
  const session = await startSession(page, client, opts);
  await session.controller.measure("load", async () => {
    await page.goto(`${origin}/`);
    await expect(page).toHaveTitle("ready");
  });
  const { report } = await session.finish("run-conditions");
  await page.close();
  return report;
}

/** how many requests of the run (one load: the page and its script) skipped the network */
const fromCache = (report: PerfReport) => report.network.fromCacheCount;

/**
 * A context whose HTTP cache already holds the page and its script. The
 * priming page stays open: closing it right after the load can drop the cache
 * entries still being written.
 */
async function primedContext(): Promise<BrowserContext> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${origin}/`);
  await expect(page).toHaveTitle("ready");
  await page.waitForLoadState("networkidle");
  return context;
}

test("by default a session leaves the cache as the context has it", async () => {
  const context = await primedContext();
  expect(fromCache(await measureLoad(context, {}))).toBe(2);
  await context.close();
});

test("a cold run clears the cache the context already had", async () => {
  const context = await primedContext();
  expect(fromCache(await measureLoad(context, { cache: "cold" }))).toBe(0);
  await context.close();
});

test("a run with the cache disabled fetches every request again", async () => {
  const context = await primedContext();
  expect(fromCache(await measureLoad(context, { cache: "disabled" }))).toBe(0);
  await context.close();
});

test("a lossy profile keeps its latency, and packet loss alone loads the page", async () => {
  const context = await browser.newContext();
  const lossy = await measureLoad(context, {
    netProfile: { latency: LATENCY_MS, downloadThroughput: -1, uploadThroughput: -1, packetLoss: 5 },
  });
  const doc = lossy.spans[0]!.network.requests.find((r) => r.url === `${origin}/`)!;
  expect(doc.durationMs).toBeGreaterThanOrEqual(LATENCY_MS);
  await context.close();

  const context2 = await browser.newContext();
  const lossOnly = await measureLoad(context2, {
    netProfile: { latency: 0, downloadThroughput: -1, uploadThroughput: -1, packetLoss: 5 },
  });
  expect(lossOnly.spans[0]!.network.requests.length).toBeGreaterThanOrEqual(2);
  await context2.close();
});

test("the CLI's warm run measures from a cache one unmeasured load filled", async () => {
  test.setTimeout(60_000);
  expect(fs.existsSync(CLI), `${CLI} is missing: run pnpm build first`).toBe(true);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lb-cli-cache-"));
  try {
    const scenario = path.join(dir, "page.json");
    fs.writeFileSync(scenario, JSON.stringify({ url: `${origin}/`, steps: [{ name: "load", goto: "/" }] }));
    // not spawnSync: the server answering the CLI's browser runs in this process
    const run = async (cache: string) => {
      const out = path.join(dir, cache);
      await promisify(execFile)(process.execPath, [CLI, "run", scenario, "--out", out, "--cache", cache], { timeout: 50_000 });
      return JSON.parse(fs.readFileSync(path.join(out, "page.run0.json"), "utf8")) as PerfReport;
    };
    expect(fromCache(await run("warm"))).toBe(2);
    expect(fromCache(await run("cold"))).toBe(0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
