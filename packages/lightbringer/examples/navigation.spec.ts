import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect } from "@playwright/test";
import { chromium, type Browser } from "playwright";
import { startSession, type PerfReport } from "../src/core";

// Navigation breakdown and bfcache misses (#242), against a node:http server so
// the document requests run over a real connection.
//
// The bfcache needs the full Chromium build (`channel: "chromium"`): the
// default headless shell never restores a page. Playwright also launches with
// --disable-back-forward-cache, removed here. A no-store page that changed a
// cookie is the miss: Chrome restores no-store pages now, but not once a cookie
// changed (CacheControlNoStoreCookieModified).

const REDIRECT_HOPS = 2;

let server: http.Server;
let origin = "";
test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    const hop = /^\/hop(\d)$/.exec(path);
    if (hop) {
      const n = Number(hop[1]);
      res.writeHead(302, { location: n > 1 ? `/hop${n - 1}` : "/plain" });
      return res.end();
    }
    const noStore = path === "/no-store";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...(noStore ? { "cache-control": "no-store" } : {}) });
    const cookie = noStore ? `<script>document.cookie = "v=" + Math.random()</script>` : "";
    res.end(`<!doctype html><meta charset=utf-8><title>${path}</title><h1>${path}</h1>${cookie}`);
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
  browser = await chromium.launch({ channel: "chromium", ignoreDefaultArgs: ["--disable-back-forward-cache"] });
});
test.afterAll(async () => {
  await browser.close();
});

/** Load `first`, go to /next, and back. */
async function backAndForth(first: string): Promise<PerfReport> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const client = await context.newCDPSession(page);
  const session = await startSession(page, client, {});
  await session.controller.measure("first", () => page.goto(origin + first).then(() => {}));
  await session.controller.measure("next", () => page.goto(`${origin}/next`).then(() => {}));
  await session.controller.measure("back", async () => {
    // a page restored from the bfcache fires no load event
    await page.goBack({ waitUntil: "commit" });
    await expect(page.locator("h1")).toHaveText(first);
  });
  const { report } = await session.finish("navigation");
  await context.close();
  return report;
}

test("a single navigation reports its redirects and time before the first byte", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const client = await context.newCDPSession(page);
  const session = await startSession(page, client, {});
  await session.controller.measure("load", () => page.goto(`${origin}/hop${REDIRECT_HOPS}`).then(() => {}));
  const { report } = await session.finish("navigation");
  await context.close();

  expect(report.documents).toBeUndefined();
  expect(report.navigation).toMatchObject({ type: "navigate", redirectCount: REDIRECT_HOPS });
  expect(report.navigation!.redirectMs).toBeGreaterThan(0);
  expect(report.navigation!.waitMs).toBeGreaterThanOrEqual(0);
  expect(report.navigation).not.toHaveProperty("bfcache");
});

test("a back navigation that missed the bfcache reports why", async () => {
  const report = await backAndForth("/no-store");
  expect(report.documents?.map((d) => [new URL(d.url).pathname, d.navigation?.type])).toEqual([
    ["/no-store", "navigate"],
    ["/next", "navigate"],
    ["/no-store", "back_forward"],
  ]);
  expect(report.documents![2]!.navigation!.bfcache).toContainEqual({
    reason: "CacheControlNoStoreCookieModified",
    type: "PageSupportNeeded",
  });
  expect(report.documents![0]!.navigation).not.toHaveProperty("bfcache");
});

test("a back navigation restored from the bfcache reports no miss", async () => {
  const report = await backAndForth("/plain");
  // the restored page is the first document again, not a new one
  expect(report.documents?.map((d) => new URL(d.url).pathname)).toEqual(["/plain", "/next"]);
  for (const d of report.documents!) expect(d.navigation).not.toHaveProperty("bfcache");
});
