import { describe, expect, it } from "vitest";
import { isMissingBrowserError, isRoadrunnerError, MissingBrowserError, RoadrunnerError } from "./index.js";

describe("MissingBrowserError", () => {
  const cause = new Error("Executable doesn't exist at /ms-playwright/chromium-1/chrome");
  const err = new MissingBrowserError({ engine: "chromium", hint: "Run: npx playwright install chromium", cause });

  it("names the engine and carries the adapter's fix hint", () => {
    expect(err.message).toBe("roadrunner: no chromium browser is installed. Run: npx playwright install chromium");
    expect(err.engine).toBe("chromium");
    expect(err.hint).toBe("Run: npx playwright install chromium");
    expect(err.code).toBe("missing-browser");
    expect(err.name).toBe("MissingBrowserError");
    expect(err.cause).toBe(cause);
  });

  it("has no own cause property when none was given", () => {
    expect(Object.hasOwn(new MissingBrowserError({ engine: "webkit", hint: "h" }), "cause")).toBe(false);
  });

  it("is a RoadrunnerError and an Error", () => {
    expect(err).toBeInstanceOf(MissingBrowserError);
    expect(err).toBeInstanceOf(RoadrunnerError);
    expect(err).toBeInstanceOf(Error);
  });
});

describe("isRoadrunnerError / isMissingBrowserError", () => {
  it("recognise roadrunner's own errors", () => {
    const missing = new MissingBrowserError({ engine: "webkit", hint: "h" });
    const invalid = new RoadrunnerError("invalid-spec", "bad");
    expect(isRoadrunnerError(missing)).toBe(true);
    expect(isMissingBrowserError(missing)).toBe(true);
    expect(isRoadrunnerError(invalid)).toBe(true);
    expect(isMissingBrowserError(invalid)).toBe(false);
  });

  it("does not call a bare missing-browser RoadrunnerError a MissingBrowserError", () => {
    expect(isMissingBrowserError(new RoadrunnerError("missing-browser", "m"))).toBe(false);
  });

  it("do not trust a lookalike code on a plain Error", () => {
    const lookalike = Object.assign(new Error("x"), { code: "missing-browser", engine: "chromium", hint: "h" });
    expect(isRoadrunnerError(lookalike)).toBe(false);
    expect(isMissingBrowserError(lookalike)).toBe(false);
    expect(isRoadrunnerError(undefined)).toBe(false);
  });

  it("recognise an error from another copy of roadrunner (same global brand, different class)", () => {
    const foreign = Object.assign(new Error("roadrunner: no chromium browser is installed. h"), {
      code: "missing-browser",
      engine: "chromium",
      hint: "h",
      [Symbol.for("@mizchi/roadrunner/error")]: true,
    });
    expect(isMissingBrowserError(foreign)).toBe(true);
  });
});
