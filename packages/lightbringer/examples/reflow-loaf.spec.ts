import { test, expect } from "@playwright/test";
import { startSession } from "../src/core";

// LoAF script attribution on the forced-reflow scenario: the click handler
// forces a layout per item (2000). React delegates events to the root, so the
// script LoAF names is react-dom's dispatcher, not App.tsx: assert the invoker
// type and a non-empty source, never the file.
test("reflow click: cpu.loafScripts names the event listener; cpu.forcedLayoutMs > 0", async ({ page }) => {
  const client = await page.context().newCDPSession(page);
  const session = await startSession(page, client);
  await page.goto("/?scenario=reflow");
  await expect(page.locator("#thrash")).toBeVisible();
  await session.controller.measure("reflow-click", async () => {
    await page.locator("#thrash").click();
  });
  const { report } = await session.finish("reflow-loaf");
  const cpu = report.spans.find((s) => s.name === "reflow-click")!.cpu;
  const listener = cpu.loafScripts?.find((l) => l.invokerType === "event-listener");
  expect(listener, JSON.stringify(cpu)).toBeDefined();
  expect(listener!.source).not.toBe("");
  expect(cpu.forcedLayoutMs ?? 0).toBeGreaterThan(0);
});
