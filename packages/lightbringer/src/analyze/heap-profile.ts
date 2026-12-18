import { kb } from "./util";

/** A node of CDP's `HeapProfiler.SamplingHeapProfile`. */
export interface SamplingHeapProfileNode {
  callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number; scriptId?: string };
  /** bytes of the sampled allocations made by this frame and still live when the profile was read */
  selfSize: number;
  id: number;
  children: SamplingHeapProfileNode[];
}

/** One allocating function of a {@link HeapProfileReport}. */
export interface HeapAllocator {
  /** "(anonymous)" for an unnamed function; V8's own frames keep their names, e.g. "(V8 API)" */
  function: string;
  url: string;
  /** where the function is defined, 1-based */
  line: number;
  /** 1-based */
  column: number;
  selfKB: number;
}

/**
 * What the sampling heap profiler saw still live at the end of the run, after
 * a forced GC, by allocating function. Sampled: an allocation is picked about
 * once per `samplingIntervalBytes`, so small totals are estimates.
 */
export interface HeapProfileReport {
  samplingIntervalBytes: number;
  totalKB: number;
  /** the 10 functions with the most live sampled bytes, largest first */
  top: HeapAllocator[];
}

const TOP = 10;

/** Rank the frames of a sampling heap profile by live bytes; undefined when nothing sampled was live. */
export function summarizeHeapProfile(
  profile: { head: SamplingHeapProfileNode },
  samplingIntervalBytes: number,
): HeapProfileReport | undefined {
  // A function shows up once per call path: the same frame is merged.
  const byFrame = new Map<string, { frame: SamplingHeapProfileNode["callFrame"]; bytes: number }>();
  let total = 0;
  const stack = [profile.head];
  while (stack.length > 0) {
    const n = stack.pop()!;
    stack.push(...n.children);
    if (n.selfSize <= 0) continue;
    total += n.selfSize;
    const f = n.callFrame;
    const key = `${f.functionName}\n${f.url}\n${f.lineNumber}\n${f.columnNumber}`;
    const hit = byFrame.get(key);
    if (hit) hit.bytes += n.selfSize;
    else byFrame.set(key, { frame: f, bytes: n.selfSize });
  }
  if (total === 0) return undefined;
  const top = [...byFrame.values()]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, TOP)
    .map(({ frame, bytes }) => ({
      function: frame.functionName || "(anonymous)",
      url: frame.url,
      line: frame.lineNumber + 1,
      column: frame.columnNumber + 1,
      selfKB: kb(bytes),
    }));
  return { samplingIntervalBytes, totalKB: kb(total), top };
}
