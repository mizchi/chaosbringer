import { describe, expect, it } from "vitest";
import { summarizeHeapProfile, type SamplingHeapProfileNode } from "./heap-profile";

const node = (
  functionName: string,
  url: string,
  lineNumber: number,
  selfSize: number,
  children: SamplingHeapProfileNode[] = [],
): SamplingHeapProfileNode => ({
  callFrame: { functionName, url, lineNumber, columnNumber: 4, scriptId: "1" },
  selfSize,
  id: Math.floor(Math.random() * 1e9),
  children,
});

describe("summarizeHeapProfile", () => {
  it("ranks the functions whose sampled allocations were still live, merging the same frame across call paths", () => {
    const head = node("(root)", "", -1, 0, [
      node("main", "http://a.test/app.js", 9, 1024, [node("leaky", "http://a.test/app.js", 19, 200 * 1024)]),
      node("other", "http://a.test/app.js", 29, 0, [node("leaky", "http://a.test/app.js", 19, 56 * 1024)]),
      node("", "http://a.test/vendor.js", 0, 32 * 1024),
    ]);
    expect(summarizeHeapProfile({ head }, 32768)).toEqual({
      samplingIntervalBytes: 32768,
      totalKB: 289,
      top: [
        { function: "leaky", url: "http://a.test/app.js", line: 20, column: 5, selfKB: 256 },
        { function: "(anonymous)", url: "http://a.test/vendor.js", line: 1, column: 5, selfKB: 32 },
        { function: "main", url: "http://a.test/app.js", line: 10, column: 5, selfKB: 1 },
      ],
    });
  });

  it("keeps the 10 largest", () => {
    const head = node("(root)", "", -1, 0, Array.from({ length: 12 }, (_, i) => node(`f${i}`, "http://a.test/a.js", i, (i + 1) * 1024)));
    const top = summarizeHeapProfile({ head }, 32768)!.top;
    expect(top.map((t) => t.function)).toEqual(["f11", "f10", "f9", "f8", "f7", "f6", "f5", "f4", "f3", "f2"]);
  });

  it("is absent when nothing sampled was live", () => {
    expect(summarizeHeapProfile({ head: node("(root)", "", -1, 0) }, 32768)).toBeUndefined();
  });
});
