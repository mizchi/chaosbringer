import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The export map is the contract consumers build against: each entry must be
// built from a source entry, and its types must sit next to its JS.
const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

describe("package.json", () => {
  it("is @mizchi/roadrunner at 0.x, private until its first release", () => {
    expect(pkg.name).toBe("@mizchi/roadrunner");
    expect(pkg.version).toMatch(/^0\.\d+\.\d+$/);
    expect(pkg.private).toBe(true);
    expect(pkg.publishConfig).toEqual({ access: "public" });
  });

  it("exports the core, playwright and cdp entries", () => {
    expect(Object.keys(pkg.exports ?? {})).toEqual([".", "./playwright", "./cdp"]);
  });

  it.each([".", "./playwright", "./cdp"])("builds %s from a src entry, types next to JS", (key) => {
    const entry = pkg.exports?.[key];
    expect(entry?.import).toMatch(/^\.\/dist\/.+\.js$/);
    expect(entry.types).toBe(entry.import.replace(/\.js$/, ".d.ts"));
    const src = entry.import.replace(/^\.\/dist\//, "src/").replace(/\.js$/, ".ts");
    expect(existsSync(join(root, src)), `${src} exists`).toBe(true);
  });

  it("ships dist without source maps", () => {
    expect(pkg.files).toEqual(["dist", "!dist/**/*.map"]);
  });
});
