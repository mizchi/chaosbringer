import { test, expect } from "../src/index";

// Minimal example measuring a page: the fixture app the config's webServer
// serves (its default route). Not example.com: that page says not to rely on
// it for testing, and it no longer has a heading to wait for.
//   pnpm exec playwright test                          # numbers only
//   PERF_TRACE=1 pnpm exec playwright test             # also save a Chrome trace
//   pnpm exec playwright test --repeat-each=5 && pnpm median
//
// Reports land in perf-results/<title>.run<idx>.json and a summary is logged.

test.describe("perf: minimal example", () => {
  test("measure initial load and a follow-up navigation", async ({
    page,
    perf,
  }) => {
    await perf.measure("initial-load", async () => {
      await page.goto("/");
      // The fixture's own heading: outside CI the config reuses whatever
      // already serves the port, and this must not measure a foreign app.
      await expect(page.getByRole("heading", { name: /^rerender/ })).toBeVisible();
    });

    // App spans: a region your app code wraps with withSpan() shows up nested
    // inside the operation span. Here we emit one manually to demonstrate.
    await perf.measure("app-work", async () => {
      await page.evaluate(() => {
        performance.mark("demo:start");
        const t0 = performance.now();
        while (performance.now() - t0 < 20) {
          /* busy */
        }
        performance.measure("demo-work", {
          start: "demo:start",
          detail: { __lbSpan: true, attributes: { kind: "cpu" } },
        });
      });
    });
  });
});
