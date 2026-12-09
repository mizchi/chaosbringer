import { test, expect } from "@playwright/test";
import { startSession, logSummary } from "../src/core";

// Item 2 of #235: the span's worst interaction is tied to the LoAFs overlapping
// it, and the script that made it slow is named. The handler is a native
// listener in its own classic script (not React, whose delegation would name
// react-dom), so the culprit's file and function are assertable.
test("slow click: interaction.scripts[0] names slowClickHandler in slow-click.js; summary prints it", async ({ page }) => {
  const client = await page.context().newCDPSession(page);
  const session = await startSession(page, client);
  await page.goto("/slow-click.html");
  await expect(page.locator("#slow")).toBeVisible();
  await session.controller.measure("slow-click", async () => {
    await page.locator("#slow").click();
    await expect(page.locator("#out")).toHaveText("clicked");
  });
  const { report } = await session.finish("interaction-culprit");
  const it = report.spans.find((s) => s.name === "slow-click")!.interaction;
  expect(it, JSON.stringify(report.spans)).toBeDefined();
  const culprit = it!.scripts?.[0];
  expect(culprit?.source, JSON.stringify(it)).toMatch(/\/slow-click\.js$/);
  expect(culprit!.function).toBe("slowClickHandler");
  expect(culprit!.invokerType).toBe("event-listener");
  expect(culprit!.subpart).toBe("processing-duration");
  expect(culprit!.intersectingMs).toBeGreaterThan(100);
  const b = it!.breakdown!;
  expect(b.scriptMs).toBeGreaterThan(100);
  expect(Math.abs(b.scriptMs + b.styleAndLayoutMs + b.paintMs + b.unattributedMs - it!.maxDurationMs)).toBeLessThanOrEqual(1);

  const logs: string[] = [];
  const spy = (msg: unknown) => logs.push(String(msg));
  const orig = console.log;
  console.log = spy;
  try {
    logSummary(report);
  } finally {
    console.log = orig;
  }
  // oxlint-disable-next-line no-control-regex -- ESC is what the palette emits
  const out = logs.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  expect(out).toMatch(/↳ culprit event-listener \/slow-click\.js:slowClickHandler \d+(\.\d)?ms in processing-duration/);
  expect(out).toMatch(/↳ split\s+script \d/);
});
