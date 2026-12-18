import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { startSession, type SessionOptions } from "../src/core";

// Compositing (#237): an animation of `left` runs on the main thread, one of
// `transform` on the compositor; 30 `will-change: transform` boxes each get a
// layer.

const ORIGIN = "http://lb-comp.test";
const PAGE = `<!doctype html><meta charset=utf8><title>comp</title><style>
@keyframes slideLeft { from { left: 0 } to { left: 200px } }
@keyframes slideTransform { from { transform: translateX(0) } to { transform: translateX(200px) } }
.left { position: relative; animation: slideLeft 1s infinite; width: 50px; height: 50px; background: red }
.transform { animation: slideTransform 1s infinite; width: 50px; height: 50px; background: green }
.layer { will-change: transform; width: 10px; height: 10px }
</style>
<div class=left id=L></div><div class=transform id=T></div>${'<div class=layer></div>'.repeat(30)}`;

async function measure(page: Page, opts: SessionOptions) {
  await page.route(`${ORIGIN}/**`, (route) => route.fulfill({ contentType: "text/html", body: PAGE }));
  const client = await page.context().newCDPSession(page);
  const session = await startSession(page, client, opts);
  await session.controller.measure("animate", async () => {
    await page.goto(`${ORIGIN}/`);
    await page.waitForTimeout(500);
  });
  return (await session.finish("compositing")).report;
}

const expectCompositing = (report: Awaited<ReturnType<typeof measure>>) => {
  const c = report.compositing!;
  expect(c.nonCompositedAnimations).toEqual([
    expect.objectContaining({ name: "slideLeft", node: expect.stringContaining("id='L'"), unsupportedProperties: ["left"] }),
  ]);
  expect(c.nonCompositedAnimations![0]!.reasons).toContain("UnsupportedCSSProperty");
  expect(c.layers!.count).toBeGreaterThanOrEqual(30);
  expect(c.layers!.reasons[0]).toEqual({ reason: "WillChangeTransform", count: 30 });
};

test("reports the non-composited animation and the layers, tracing animations alone", async ({ page }) => {
  expectCompositing(await measure(page, { compositing: true }));
});

test("reports the same from a full trace when one runs", async ({ page }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lb-comp-"));
  try {
    const tracePath = path.join(dir, "trace.json");
    expectCompositing(await measure(page, { compositing: true, trace: true, tracePath }));
    // the animation category went into the saved trace too
    expect(fs.readFileSync(tracePath, "utf8")).toContain('"name":"Animation"');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a session without compositing reports none", async ({ page }) => {
  expect(await measure(page, {})).not.toHaveProperty("compositing");
});
