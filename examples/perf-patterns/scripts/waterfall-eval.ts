/**
 * How well lightbringer's waterfall graph (`span.network.waterfall`) reads
 * the catalog. Crawls both variants of every pattern and, on the spans of
 * the pattern's `expect.key`, compares:
 *
 * - the advice kinds on the slow variant with the shape the README's
 *   "Waterfall shapes" table puts the pattern in (A to D), and
 * - the slow variant's biggest `estimatedMs` with what the fix measured:
 *   the drop in `effectiveMs` (max of the span's duration and settledMs)
 *   from slow to fixed.
 *
 * A fixed variant with advice, or a pattern outside the table with advice,
 * is listed for a look: not every one is wrong (a fix can leave a shorter
 * chain), but each is a place the graph speaks where the catalog says
 * nothing.
 *
 *   tsx scripts/waterfall-eval.ts                 # every pattern, 1 run each
 *   RUNS=3 PATTERN=request-waterfall tsx scripts/waterfall-eval.ts
 *   OUT=/path/result.json tsx scripts/waterfall-eval.ts
 */

import { writeFileSync } from "node:fs";
import { compilePerfKeyGlob, type PerfSpanReport } from "chaosbringer";
import { measureVariant, median, readPath, spansOf } from "../src/measure.js";
import type { Pattern, Variant } from "../src/pattern.js";
import { loadPatterns } from "../src/registry.js";

type Kind = "parallelize" | "serial-chain" | "batch" | "preload" | "start-with-import";

/** README "Waterfall shapes", A to D: the advice a slow variant should get. */
const EXPECTED: Record<string, { shape: string; kinds: Kind[] }> = {
  "request-waterfall": { shape: "A", kinds: ["parallelize"] },
  "waterfall-amplifies-delay": { shape: "A", kinds: ["parallelize"] },
  "dependent-chain-combine": { shape: "A", kinds: ["serial-chain"] },
  "n-plus-one": { shape: "B", kinds: ["batch"] },
  "css-import-chain": { shape: "C", kinds: ["preload"] },
  "late-font-discovery": { shape: "C", kinds: ["preload"] },
  "late-discovered-lcp": { shape: "C", kinds: ["preload"] },
  "module-import-chain": { shape: "D", kinds: ["preload"] },
  "unbundled-modules": { shape: "D", kinds: ["preload"] },
  "eager-heavy-bundle": { shape: "D", kinds: ["preload"] },
  "script-injected-tag-chain": { shape: "D", kinds: ["preload"] },
  "fetch-after-bundle": { shape: "D", kinds: ["preload"] },
  // a click: no document to name the request in, so it is started beside the import()
  "lazy-chunk-then-fetch": { shape: "D", kinds: ["start-with-import"] },
};

interface VariantResult {
  spans: number;
  /** advice kinds seen on any matching span */
  kinds: string[];
  /** median over spans of the span's biggest estimatedMs (0 for a span without advice) */
  estimatedMs: number | null;
  effectiveMs: number | null;
  depth: number | null;
  /** one matching span's advice, for reading */
  sample?: unknown;
}

interface Row {
  id: string;
  shape?: string;
  expected?: Kind[];
  slow: VariantResult;
  fixed: VariantResult;
  /** slow − fixed effectiveMs */
  measuredMs: number | null;
  /**
   * `incomplete`: a variant had no span matching the key (perf attachment
   * failed), so no advice is not evidence. `error`: the crawl threw.
   */
  verdict: "hit" | "wrong-kind" | "miss" | "quiet" | "noise" | "incomplete" | "error";
  error?: string;
}

const NO_RESULT: VariantResult = { spans: 0, kinds: [], estimatedMs: null, effectiveMs: null, depth: null };

async function variantResult(pattern: Pattern, variant: Variant, runs: number): Promise<VariantResult> {
  const m = await measureVariant(pattern, variant, { runs });
  const re = compilePerfKeyGlob(pattern.expect.key);
  const spans: PerfSpanReport[] = m.reports.flatMap(spansOf).filter((s) => re.test(s.key));
  const kinds = new Set<string>();
  const est: number[] = [];
  const eff: number[] = [];
  const depth: number[] = [];
  let sample: unknown;
  for (const s of spans) {
    const wf = s.network.waterfall;
    for (const a of wf?.advice ?? []) kinds.add(a.kind);
    est.push(Math.max(0, ...(wf?.advice ?? []).map((a) => a.estimatedMs)));
    depth.push(wf?.depth ?? s.network.waves);
    const e = readPath(s, "effectiveMs");
    if (e !== undefined) eff.push(e);
    if (!sample && (wf?.advice.length || process.env.SAMPLE_ALL) && wf) sample = { path: wf.path.map((n) => [n.edge ?? "-", n.url.replace(/^https?:\/\/[^/]+/, ""), n.startOffsetMs, n.durationMs]), advice: wf.advice };
  }
  return { spans: spans.length, kinds: [...kinds].sort(), estimatedMs: median(est), effectiveMs: median(eff), depth: median(depth), ...(sample ? { sample } : {}) };
}

function verdictOf(expected: Kind[] | undefined, slow: VariantResult, fixed: VariantResult): Row["verdict"] {
  if (slow.spans === 0 || fixed.spans === 0) return "incomplete";
  if (!expected) return slow.kinds.length > 0 ? "noise" : "quiet";
  if (slow.kinds.length === 0) return "miss";
  return expected.some((k) => slow.kinds.includes(k)) ? "hit" : "wrong-kind";
}

const runs = Number(process.env.RUNS ?? "1");
const patterns = await loadPatterns();
const rows: Row[] = [];
for (const p of patterns) {
  const exp = EXPECTED[p.id];
  try {
    const slow = await variantResult(p, "slow", runs);
    const fixed = await variantResult(p, "fixed", runs);
    const measuredMs = slow.effectiveMs !== null && fixed.effectiveMs !== null ? Math.round(slow.effectiveMs - fixed.effectiveMs) : null;
    const row: Row = { id: p.id, ...(exp ? { shape: exp.shape, expected: exp.kinds } : {}), slow, fixed, measuredMs, verdict: verdictOf(exp?.kinds, slow, fixed) };
    rows.push(row);
    console.error(`${p.id}: ${row.verdict}  slow=[${slow.kinds}] est=${slow.estimatedMs} fixed=[${fixed.kinds}] measured=${measuredMs}`);
  } catch (e) {
    const error = (e as Error).message.split("\n")[0];
    rows.push({ id: p.id, ...(exp ? { shape: exp.shape, expected: exp.kinds } : {}), slow: NO_RESULT, fixed: NO_RESULT, measuredMs: null, verdict: "error", error });
    console.error(`${p.id}: error ${error}`);
  }
}

const table = [
  "| pattern | shape | expected | slow: advice | est. ms | measured ms | fixed: advice | verdict |",
  "|---|---|---|---|---|---|---|---|",
  ...rows
    .filter((r) => r.shape || r.slow.kinds.length || r.fixed.kinds.length || r.verdict === "error" || r.verdict === "incomplete")
    .map((r) => `| ${r.id} | ${r.shape ?? "–"} | ${r.expected?.join(", ") ?? "–"} | ${r.slow.kinds.join(", ") || "–"} | ${r.slow.estimatedMs ?? "–"} | ${r.measuredMs ?? "–"} | ${r.fixed.kinds.join(", ") || "–"} | ${r.verdict} |`),
];
const count = (v: Row["verdict"]) => rows.filter((r) => r.verdict === v).length;
console.log(table.join("\n"));
console.log(
  `\nshaped: ${count("hit")} hit, ${count("wrong-kind")} wrong kind, ${count("miss")} miss; unshaped: ${count("noise")} with advice, ${count("quiet")} quiet; fixed variants with advice: ${rows.filter((r) => r.fixed.kinds.length).length}; ${count("incomplete")} incomplete, ${count("error")} error`,
);
if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify(rows, null, 1));
if (count("error") + count("incomplete") > 0) process.exitCode = 1;
