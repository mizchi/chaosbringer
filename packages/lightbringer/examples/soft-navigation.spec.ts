import { test, expect, type Page } from "@playwright/test";
import { startSession } from "../src/core";

// Per-route vitals of soft navigations (#238). Chromium reports
// `soft-navigation` entries by default (no launch flag) since 151: a click that
// pushes a history entry and repaints the page's content is one.

const ORIGIN = "http://lb-spa.test";
const SPA = `<!doctype html><meta charset=utf8><title>spa</title>
<nav><a id=a href="/a">A</a> <a id=b href="/b">B</a></nav>
<main id=m><h1>home</h1><p>${"intro ".repeat(80)}</p></main>
<script>
  document.querySelectorAll("nav a").forEach((a) => a.addEventListener("click", (ev) => {
    ev.preventDefault();
    history.pushState({}, "", a.href);
    document.getElementById("m").innerHTML =
      "<h1>route " + a.id + "</h1><p>" + (a.id + " text ").repeat(150) + "</p>";
  }));
</script>`;

/** Wait until the browser has reported `n` soft navigations: an entry comes once the route's paint is presented. */
const softNavigationsReported = (page: Page, n: number) =>
  page.waitForFunction((n) => performance.getEntriesByType("soft-navigation").length >= n, n);

async function serve(page: Page) {
  await page.route(`${ORIGIN}/**`, (route) => route.fulfill({ contentType: "text/html", body: SPA }));
}

test("reports per-route vitals for each soft navigation, leaving the page's vitals as they were", async ({ page }) => {
  await serve(page);
  const client = await page.context().newCDPSession(page);
  const session = await startSession(page, client, { softNavigations: true });
  await session.controller.measure("load", () => page.goto(`${ORIGIN}/`).then(() => {}));
  await session.controller.measure("to-a", () => page.locator("#a").click());
  await expect(page.locator("h1")).toHaveText("route a");
  await session.controller.measure("to-b", () => page.locator("#b").click());
  await expect(page.locator("h1")).toHaveText("route b");
  await softNavigationsReported(page, 2);
  const { report } = await session.finish("spa");

  const navs = report.softNavigations!;
  expect(navs.map((s) => new URL(s.url).pathname)).toEqual(["/a", "/b"]);
  for (const s of navs) {
    expect(s.startMs).toBeGreaterThan(0);
    expect(s.vitals.FCP!.value).toBeGreaterThanOrEqual(0);
    expect(s.vitals.LCP!.value).toBeGreaterThanOrEqual(s.vitals.FCP!.value);
    expect(s.vitals).not.toHaveProperty("TTFB");
  }
  expect(navs[1]!.startMs).toBeGreaterThan(navs[0]!.startMs);
  // one document: the soft navigations are not documents
  expect(report.documents).toBeUndefined();
  // the page's own LCP is the home page's, finalized by the first click as before
  expect(report.vitals.LCP!.value).toBeLessThan(navs[0]!.startMs);
});

test("a run without a soft navigation reports none", async ({ page }) => {
  await serve(page);
  const client = await page.context().newCDPSession(page);
  const session = await startSession(page, client, { softNavigations: true });
  await session.controller.measure("load", () => page.goto(`${ORIGIN}/`).then(() => {}));
  const { report } = await session.finish("no-spa");
  expect(report).not.toHaveProperty("softNavigations");
});

test("a session that did not ask reports none and adds no listeners for it", async ({ context }) => {
  const run = async (softNavigations: boolean) => {
    const page = await context.newPage();
    await serve(page);
    const client = await context.newCDPSession(page);
    const session = await startSession(page, client, { softNavigations });
    await page.goto(`${ORIGIN}/`);
    const listeners =
      (await client.send("Performance.getMetrics")).metrics.find((m) => m.name === "JSEventListeners")?.value ?? 0;
    // in a span, as a scenario step is: its settle waits for the route's paint
    await session.controller.measure("to-a", () => page.locator("#a").click());
    await expect(page.locator("h1")).toHaveText("route a");
    await softNavigationsReported(page, 1);
    const { report } = await session.finish("opt");
    await page.close();
    return { listeners, report };
  };
  const off = await run(false);
  expect(off.report).not.toHaveProperty("softNavigations");
  const on = await run(true);
  expect(on.report.softNavigations).toHaveLength(1);
  expect(on.listeners).toBeGreaterThan(off.listeners);
});
