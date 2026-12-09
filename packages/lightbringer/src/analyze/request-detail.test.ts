import { describe, expect, it } from "vitest";
import type { NetReq } from "./network";
import { finalPriority, isBelowHigh, parseServerTiming, requestPhases } from "./request-detail";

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

  it("strips control characters from desc, so a server cannot write escapes into the summary", () => {
    expect(parseServerTiming({ "server-timing": 'db;desc="a\x1b[31mb"' })).toEqual([{ name: "db", description: "a[31mb" }]);
  });

  it("takes dur as a decimal number only (no hex)", () => {
    expect(parseServerTiming({ "server-timing": "a;dur=0x10, b;dur=1e3, c;dur=-2.5" })).toEqual([
      { name: "a" },
      { name: "b", durationMs: 1000 },
      { name: "c", durationMs: -2.5 },
    ]);
  });

  it("drops a dur that overflows to Infinity", () => {
    expect(parseServerTiming({ "server-timing": "a;dur=1e999" })).toEqual([{ name: "a" }]);
  });

  it("strips bidi overrides / isolates and line separators from desc", () => {
    expect(parseServerTiming({ "server-timing": 'db;desc="a\u202eb\u2066c\u2028d\u2029e\u202af\u2069g"' })).toEqual([{ name: "db", description: "abcdefg" }]);
  });

  it("strips C1 control characters from desc too", () => {
    expect(parseServerTiming({ "server-timing": 'db;desc="a\u009b31mb"' })).toEqual([{ name: "db", description: "a31mb" }]);
  });

  it("keeps , and ; inside a quoted desc", () => {
    expect(parseServerTiming({ "server-timing": 'db;desc="a, b", app' })).toEqual([{ name: "db", description: "a, b" }, { name: "app" }]);
    expect(parseServerTiming({ "server-timing": 'db;desc="x;y";dur=3' })).toEqual([{ name: "db", description: "x;y", durationMs: 3 }]);
    expect(parseServerTiming({ "server-timing": 'db;desc="say \\"hi\\", ok"' })).toEqual([{ name: "db", description: 'say "hi", ok' }]);
  });

  it("does not throw on an unterminated quoted desc", () => {
    expect(() => parseServerTiming({ "server-timing": 'db;desc="a, b' })).not.toThrow();
    expect(parseServerTiming({ "server-timing": 'db;desc="a, b' })[0]?.name).toBe("db");
  });

  it("caps desc at 200 characters and drops an entry whose name is longer", () => {
    const [e] = parseServerTiming({ "server-timing": `db;desc="${"x".repeat(100_000)}"` });
    expect(e?.description).toBe(`${"x".repeat(200)}…`);
    expect(parseServerTiming({ "server-timing": `${"n".repeat(201)};dur=1, ok` })).toEqual([{ name: "ok" }]);
  });

  it("does not split a surrogate pair when it caps desc", () => {
    const [e] = parseServerTiming({ "server-timing": `db;desc="${"a".repeat(199)}\u{1F600}tail"` });
    expect(e?.description).toBe(`${"a".repeat(199)}…`);
  });

  it("keeps at most 16 entries", () => {
    const header = Array.from({ length: 20 }, (_, i) => `m${i};dur=${i}`).join(", ");
    expect(parseServerTiming({ "server-timing": header })).toEqual(
      Array.from({ length: 16 }, (_, i) => ({ name: `m${i}`, durationMs: i })),
    );
  });
});

describe("requestPhases", () => {
  it("measures the server wait to receiveHeadersEnd when receiveHeadersStart is missing", () => {
    const r: NetReq = {
      url: "http://a.test/x",
      type: "Fetch",
      startMono: 100,
      startEpochMs: 1_700_000_000_000,
      connectionReused: true,
      timing: { requestTime: 100, sendStart: 1, sendEnd: 1.5, receiveHeadersStart: -1, receiveHeadersEnd: 31.5 },
    };
    expect(requestPhases(r)?.waitMs).toBe(30);
  });
});

describe("finalPriority", () => {
  it("is the latest priority, falling back to the initial one", () => {
    const base = { url: "http://a.test/", type: "Image", startMono: 0, startEpochMs: 0 };
    expect(finalPriority({ ...base, initialPriority: "Low", priority: "High" })).toBe("High");
    expect(finalPriority({ ...base, initialPriority: "Low" })).toBe("Low");
    expect(finalPriority(base)).toBeUndefined();
  });
});

describe("isBelowHigh", () => {
  it("is true for VeryLow / Low / Medium and false for High / VeryHigh / unknown / undefined", () => {
    for (const p of ["VeryLow", "Low", "Medium"]) expect(isBelowHigh(p)).toBe(true);
    for (const p of ["High", "VeryHigh", "Bogus", undefined]) expect(isBelowHigh(p)).toBe(false);
  });
});
