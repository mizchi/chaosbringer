import { describe, expect, it } from "vitest";
import { parseServerTiming } from "./request-detail";

describe("parseServerTiming", () => {
  it("parses several entries, with and without dur / desc", () => {
    expect(
      parseServerTiming({ "Server-Timing": 'db;dur=53.2;desc="Database", cache;desc=hit, edge, app;dur=12' }),
    ).toEqual([
      { name: "db", durationMs: 53.2, description: "Database" },
      { name: "cache", description: "hit" },
      { name: "edge" },
      { name: "app", durationMs: 12 },
    ]);
  });

  it("parses two headers joined with \\n into all their entries", () => {
    expect(parseServerTiming({ "Server-Timing": 'db;dur=120;desc="query"\nrender;dur=30, total;dur=160' })).toEqual([
      { name: "db", durationMs: 120, description: "query" },
      { name: "render", durationMs: 30 },
      { name: "total", durationMs: 160 },
    ]);
  });

  it("finds the header case-insensitively (a lowercase key)", () => {
    expect(parseServerTiming({ "content-type": "text/html", "server-timing": "a;dur=1, b;dur=2" })).toEqual([
      { name: "a", durationMs: 1 },
      { name: "b", durationMs: 2 },
    ]);
  });

  it("drops a dur that is not a number but keeps the entry", () => {
    expect(parseServerTiming({ "server-timing": "db;dur=abc" })).toEqual([{ name: "db" }]);
  });

  it("yields no entries for a malformed header, without throwing", () => {
    for (const value of ["", ";;;", '=;dur=1, ;desc="x",  ', '"quoted";dur=1', "a b;dur=1", "\u0000"]) {
      expect(parseServerTiming({ "server-timing": value })).toEqual([]);
    }
    expect(parseServerTiming({ "server-timing": 42 })).toEqual([]);
    expect(parseServerTiming(undefined)).toEqual([]);
    expect(parseServerTiming({})).toEqual([]);
  });
});
