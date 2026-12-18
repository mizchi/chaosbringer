import { test, expect } from "@playwright/test";
import { startSession } from "../src/core";

// Sampling heap profile (#236): which functions allocated what was still live
// at the end of the run. One click retains 4 MB from a named function and
// allocates as much garbage from another: only the first may be reported.

const ORIGIN = "http://lb-heap.test";
const PAGE = `<!doctype html><meta charset=utf8><title>heap</title>
<script src="/app.js"></script>
<button id=b onclick="leakyAllocator(); tempAllocator()">go</button>`;
const APP = `window.kept = [];
function leakyAllocator() {
  for (let i = 0; i < 64; i++) window.kept.push(new Array(8192).fill(i));
}
function tempAllocator() {
  let sum = 0;
  for (let i = 0; i < 64; i++) sum += new Array(8192).fill(i).length;
  return sum;
}`;

test("reports the function whose allocations stayed live, not the one whose were collected", async ({ page }) => {
  await page.route(`${ORIGIN}/**`, (route) =>
    route.request().url().endsWith("/app.js")
      ? route.fulfill({ contentType: "text/javascript", body: APP })
      : route.fulfill({ contentType: "text/html", body: PAGE }),
  );
  const client = await page.context().newCDPSession(page);
  const session = await startSession(page, client, { heapProfile: true });
  await page.goto(`${ORIGIN}/`);
  await session.controller.measure("allocate", () => page.locator("#b").click());
  const { report } = await session.finish("heap");

  const h = report.heapProfile!;
  expect(h.samplingIntervalBytes).toBe(32768);
  const leaky = h.top.find((t) => t.function === "leakyAllocator");
  // the frame is where the function is defined
  expect(leaky).toMatchObject({ url: `${ORIGIN}/app.js`, line: 2 });
  // 64 arrays of 8192 small integers: about 4 MB live, sampled
  expect(leaky!.selfKB).toBeGreaterThan(1024);
  expect(h.top.find((t) => t.function === "tempAllocator")?.selfKB ?? 0).toBeLessThan(leaky!.selfKB / 4);
});

test("a session without heapProfile reports none", async ({ page }) => {
  await page.route(`${ORIGIN}/**`, (route) => route.fulfill({ contentType: "text/html", body: "<p>x</p>" }));
  const client = await page.context().newCDPSession(page);
  const session = await startSession(page, client);
  await page.goto(`${ORIGIN}/`);
  const { report } = await session.finish("no-heap");
  expect(report).not.toHaveProperty("heapProfile");
});

test("two overlapping sessions on one page both report the live heap", async ({ page }) => {
  await page.route(`${ORIGIN}/**`, (route) =>
    route.request().url().endsWith("/app.js")
      ? route.fulfill({ contentType: "text/javascript", body: APP })
      : route.fulfill({ contentType: "text/html", body: PAGE }),
  );
  const a = await startSession(page, await page.context().newCDPSession(page), { heapProfile: true });
  const b = await startSession(page, await page.context().newCDPSession(page), { heapProfile: true });
  await page.goto(`${ORIGIN}/`);
  await b.controller.measure("allocate", () => page.locator("#b").click());
  const ra = await a.finish("a");
  const rb = await b.finish("b");
  for (const { report } of [ra, rb])
    expect(report.heapProfile?.top.find((t) => t.function === "leakyAllocator")?.selfKB).toBeGreaterThan(1024);
});
