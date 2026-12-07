import { test, expect } from "../src/index";
import { startSession } from "../src/core";

// Layout shift (CLS): a banner inserted ~400ms after load pushes content down.
// ?fixed reserves the space so nothing shifts. Gated via a web-vitals budget.
const url =
  process.env.BENCH_FIXED === "1" ? "/?scenario=cls&fixed" : "/?scenario=cls";

test.describe("bench: layout shift", () => {
  test("load", async ({ page, perf }) => {
    perf.setVitalsBudget({ CLS: 0.1 });
    await perf.measure("initial-load", async () => {
      await page.goto(url);
      await expect(page.locator("#content")).toBeVisible();
      await page.waitForTimeout(1200); // wait past the 400ms banner insertion
    });
  });
});

test.describe("per-span layoutShift", () => {
  const measureLoad = async (page: import("@playwright/test").Page, path: string) => {
    const client = await page.context().newCDPSession(page);
    const session = await startSession(page, client);
    await session.controller.measure("initial-load", async () => {
      await page.goto(path);
      await page.locator("#content").waitFor();
      await page.waitForTimeout(1200); // past the 400 ms banner insertion
    });
    const { report } = await session.finish(`layout-shift ${path}`);
    return report.spans[0]!;
  };

  test("the shifting variant's span scores > 0 and names the shifted element; ?fixed scores 0", async ({
    page,
  }) => {
    const shifting = await measureLoad(page, "/?scenario=cls");
    expect(shifting.layoutShift).toBeDefined();
    expect(shifting.layoutShift!.score).toBeGreaterThan(0);
    const selectors = shifting.layoutShift!.sources.map((s) => s.selector);
    // Observed in Chromium: the banner insertion is attributed to `body` and the
    // pushed `p` (h1#content is not reported as a source). Assert the shifted <p>.
    expect(selectors).toContain("p");

    const fixed = await measureLoad(page, "/?scenario=cls&fixed");
    expect(fixed.layoutShift).toBeDefined();
    expect(fixed.layoutShift!.score).toBe(0);
  });
});
