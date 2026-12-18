// Waterfall graph: a span's requests → the request each one waited for (its
// parent), the critical path through them, and what would shorten that path.
// Pure: reads NetReq records (their initiator and timing). The edges are
// inferred from CDP initiators and timing, not observed; each kind says what
// it rests on. The advice is data (kind, requests, measured saving); the
// wording is the consumer's, as for the network audit.
import { shortenUrl, type Initiator, type NetReq } from "./network";
import { round } from "./util";

/**
 * Why a request is taken to have waited for its parent:
 * - `parser`: the parent's document, stylesheet or module named it
 *   (`<script src>`, `@import`, `url()`, a static `import`); CDP's
 *   initiator URL is the parent's URL.
 * - `script`: code delivered by the parent (a script file, or the document's
 *   inline script) issued it; the issuing stack frame's URL is the parent's.
 * - `await`: the same script issued it right after the parent fetch
 *   finished (within `WATERFALL_THRESHOLDS.awaitGapMs`): the code awaited
 *   the parent's response before sending it. Inferred from timing.
 */
export type WaterfallEdge = "parser" | "script" | "await";

export interface WaterfallNode {
  url: string;
  type: string;
  /** ms from the origin (`buildWaterfall`'s, by default the first request's start) */
  startMs: number;
  /** ms from the origin; equals `startMs` when `unfinished` */
  endMs: number;
  /** no response and no failure was recorded: the end is unknown */
  unfinished?: true;
  /** index of the request it waited for */
  parent?: number;
  edge?: WaterfallEdge;
  /**
   * parent's end → this start (ms). Negative when it started before the
   * parent finished: a document or stylesheet is parsed while it streams in.
   */
  gapMs?: number;
  /** the issuing code or document: `fn  file:line`, or `file:line` for a parser */
  site?: string;
}

/**
 * What a piece of advice proposes, by the shape of the chain it is about
 * (the shapes table of examples/perf-patterns):
 * - `parallelize` (shape A): one line awaits request after request, in a
 *   loop; independent requests can be sent together (`Promise.all`).
 *   Also successive lines when no later URL carries a value from an earlier
 *   answer (`NetReq.responseValueHashes` of each awaited request known).
 * - `serial-chain` (shape A): successive lines of one script each await a
 *   response before the next request, and either a later URL carries a
 *   value only an earlier answer had (`dependent`: one server endpoint can
 *   walk the chain) or the answers were not read. `estimatedMs` is the
 *   saving when all are sent at once, the upper bound of either fix.
 * - `batch` (shape B): one response is followed by several requests from
 *   the same line (a list, then its items); one request can carry them.
 * - `preload` (shapes C, D): requests found only once another subresource
 *   arrived (an `@import`, a font in a stylesheet, a module import, a fetch
 *   in a lazily loaded script); naming them in the HTML (`<link rel=preload>`,
 *   `modulepreload`) starts them with the document's first subresources.
 *   Their siblings (found the same way by the same parent) move with them.
 * - `start-with-import` (shape D, in a step with no document): requests
 *   sent only after a script loaded in the step arrived (a lazy chunk, then
 *   its data); the code that loads the script can start them beside the
 *   `import()`.
 */
export type WaterfallAdviceKind = "parallelize" | "serial-chain" | "batch" | "preload" | "start-with-import";

export interface WaterfallAdvice {
  kind: WaterfallAdviceKind;
  /** indices into `nodes`, in start order */
  nodes: number[];
  urls: string[];
  /** the code to change: `fn  file:line`, or `fn  file:first-last` for a serial chain */
  site?: string;
  /** `serial-chain` only: a later URL carries a value that only an earlier answer had */
  dependent?: true;
  /**
   * How much earlier the last request would finish (ms), replaying the run
   * with the change: every request keeps its measured duration and its gap
   * after its parent, and the changed ones are re-parented. Contention for
   * connections and bandwidth is not modelled.
   */
  estimatedMs: number;
}

export interface Waterfall {
  /** every request, in start order */
  nodes: WaterfallNode[];
  /** from a root to the request that finished last */
  criticalPath: number[];
  /** the critical path's first start → last end (ms) */
  criticalMs: number;
  /** requests on the critical path: 1 = no request waited for another */
  depth: number;
  /** biggest saving first */
  advice: WaterfallAdvice[];
}

export const WATERFALL_THRESHOLDS = {
  /** a request sent this soon (ms) after a fetch of the same script ended is taken to have awaited it */
  awaitGapMs: 50,
  /** advice that saves less (ms) is dropped, but for a big enough batch */
  minAdviceMs: 10,
  /**
   * a batch of this many requests is kept whatever it saves in time: what it
   * saves is requests (their overhead and server work), which a fast local
   * server does not price
   */
  batchMinRequests: 3,
} as const;

/**
 * A request that reports to the server rather than fetches something (a
 * beacon, `<a ping>`, an analytics hit answered 204): the page sends it when
 * the code decides to, so there is nothing to start earlier.
 */
function isReport(r: NetReq): boolean {
  return r.type === "Ping" || r.status === 204;
}

/** Request types whose response a script can await. */
const AWAITABLE = new Set(["Fetch", "XHR"]);

/** How a node is scheduled in a replay: after `parent` ends plus `offset`, for `dur`. */
interface Slot {
  parent?: number;
  offset: number;
  dur: number;
}

/**
 * `originEpochMs` is what node times count from (a span's start); by default
 * the first request's start.
 */
export function buildWaterfall(reqs: readonly NetReq[], originEpochMs?: number): Waterfall {
  const sorted = [...reqs].sort((a, b) => a.startEpochMs - b.startEpochMs);
  if (sorted.length === 0) return { nodes: [], criticalPath: [], criticalMs: 0, depth: 0, advice: [] };
  const t0 = originEpochMs ?? sorted[0].startEpochMs;

  const nodes: WaterfallNode[] = sorted.map((r) => {
    const end = r.endEpochMs ?? r.failedEpochMs;
    return {
      url: r.url,
      type: r.type,
      startMs: round(r.startEpochMs - t0),
      endMs: round((end ?? r.startEpochMs) - t0),
      ...(end === undefined ? { unfinished: true as const } : {}),
      ...siteOfInitiator(r.initiator),
    };
  });

  for (let i = 0; i < sorted.length; i++) {
    const link = findParent(sorted, nodes, i);
    if (!link) continue;
    nodes[i].parent = link.parent;
    nodes[i].edge = link.edge;
    nodes[i].gapMs = round(nodes[i].startMs - nodes[link.parent].endMs);
  }

  const slots: Slot[] = nodes.map((n) => ({
    parent: n.parent,
    offset: n.parent === undefined ? n.startMs : n.startMs - nodes[n.parent].endMs,
    dur: n.endMs - n.startMs,
  }));

  let last = 0;
  for (let i = 1; i < nodes.length; i++) if (nodes[i].endMs > nodes[last].endMs) last = i;
  const criticalPath: number[] = [];
  for (let i: number | undefined = last; i !== undefined; i = nodes[i].parent) criticalPath.unshift(i);

  return {
    nodes,
    criticalPath,
    criticalMs: round(nodes[last].endMs - nodes[criticalPath[0]].startMs),
    depth: criticalPath.length,
    advice: adviseOnPath(sorted, nodes, slots, criticalPath),
  };
}

function findParent(
  reqs: readonly NetReq[],
  nodes: readonly WaterfallNode[],
  i: number,
): { parent: number; edge: WaterfallEdge } | undefined {
  const init = reqs[i].initiator;
  if (!init?.url) return undefined;
  // A stack frame (`fn` is set only from one): look for a fetch of the same
  // script that ended just before this request was sent.
  if (init.type === "script" && init.fn !== undefined) {
    let best: number | undefined;
    for (let j = 0; j < i; j++) {
      if (!AWAITABLE.has(reqs[j].type) || nodes[j].unfinished) continue;
      if (reqs[j].initiator?.url !== init.url) continue;
      const gap = nodes[i].startMs - nodes[j].endMs;
      if (gap < 0 || gap > WATERFALL_THRESHOLDS.awaitGapMs) continue;
      if (best === undefined || nodes[j].endMs > nodes[best].endMs) best = j;
    }
    if (best !== undefined) return { parent: best, edge: "await" };
  }
  const edge: WaterfallEdge = init.type === "parser" ? "parser" : "script";
  for (let j = i - 1; j >= 0; j--) if (reqs[j].url === init.url) return { parent: j, edge };
  // The issuing script or stylesheet was not fetched in this window (inline
  // elsewhere, cached before it): the request still came after the page's
  // document, when there is one.
  for (let j = i - 1; j >= 0; j--) if (reqs[j].type === "Document") return { parent: j, edge };
  return undefined;
}

/** The last end of a replay of `slots` with `changes` applied. */
function replayEnd(slots: readonly Slot[], changes: ReadonlyMap<number, Slot>): number {
  const ends: number[] = [];
  let max = -Infinity;
  for (let i = 0; i < slots.length; i++) {
    const s = changes.get(i) ?? slots[i];
    const start = s.parent === undefined ? s.offset : ends[s.parent] + s.offset;
    ends[i] = start + s.dur;
    max = Math.max(max, ends[i]);
  }
  return max;
}

function adviseOnPath(
  reqs: readonly NetReq[],
  nodes: readonly WaterfallNode[],
  slots: readonly Slot[],
  path: readonly number[],
): WaterfallAdvice[] {
  const base = replayEnd(slots, new Map());
  const saving = (changes: Map<number, Slot>) => round(base - replayEnd(slots, changes));
  // The await children of `p` sent from the same line as `child`: a batch is one line's requests.
  const fanOf = (p: number, child: number) =>
    nodes.flatMap((n, i) =>
      n.parent === p && n.edge === "await" && reqs[i].initiator?.line === reqs[child].initiator?.line ? [i] : [],
    );
  const advice: WaterfallAdvice[] = [];
  const used = new Set<number>();

  for (let k = 1; k < path.length; k++) {
    const node = path[k];
    if (nodes[node].edge !== "await") continue;
    const prev = path[k - 1];

    // Several requests from one line after one response: a list, then its items.
    const fan = fanOf(prev, node);
    if (fan.length >= 2) {
      const changes = new Map(fan.map((c) => [c, { parent: prev, offset: 0, dur: 0 }]));
      advice.push({
        kind: "batch",
        nodes: fan,
        urls: fan.map((c) => nodes[c].url),
        ...(nodes[node].site ? { site: nodes[node].site } : {}),
        estimatedMs: saving(changes),
      });
      fan.forEach((c) => used.add(c));
      continue;
    }

    // A run of awaits in one script: prev → node → … while each next link is
    // a single await from the same script.
    const run = [prev, node];
    while (k + 1 < path.length) {
      const next = path[k + 1];
      const sameScript = reqs[next].initiator?.url === reqs[node].initiator?.url;
      if (nodes[next].edge !== "await" || !sameScript || fanOf(path[k], next).length >= 2) break;
      run.push(next);
      k++;
    }
    const first = slots[run[0]];
    const changes = new Map(run.slice(1).map((i) => [i, { ...slots[i], parent: first.parent, offset: first.offset }]));
    const lines = run.map((i) => reqs[i].initiator?.line).filter((l): l is number => l !== undefined);
    const loop = lines.length === run.length && lines.every((l) => l === lines[0]);
    const dependent = run.slice(1).some((_, j) => dataFlows(reqs, run, j + 1));
    // Without the answers, a chain over separate lines may need each one.
    const answersRead = run.slice(0, -1).every((i) => reqs[i].responseValueHashes !== undefined);
    advice.push({
      kind: !dependent && (loop || answersRead) ? "parallelize" : "serial-chain",
      nodes: run,
      urls: run.map((i) => nodes[i].url),
      ...siteOf(reqs, run, loop),
      ...(dependent ? { dependent: true as const } : {}),
      estimatedMs: saving(changes),
    });
    run.forEach((i) => used.add(i));
  }

  // Found by another subresource: start them with the document's first
  // subresource instead (only a document can name them up front), or in a
  // step, with the first request the step sent. Siblings found the same way
  // move too: moving only the slowest of 60 imported modules ends nothing
  // sooner.
  const root = path[0];
  const found = (i: number) =>
    !used.has(i) &&
    !isReport(reqs[i]) &&
    (nodes[i].edge === "parser" || nodes[i].edge === "script") &&
    nodes[i].parent !== undefined &&
    reqs[nodes[i].parent!].type !== "Document";
  const onPath = path.filter(found);
  if (onPath.length > 0) {
    const late = nodes.flatMap((n, i) =>
      found(i) && onPath.some((p) => nodes[p].parent === n.parent && nodes[p].edge === n.edge) ? [i] : [],
    );
    const isDoc = reqs[root].type === "Document";
    const target: Slot = isDoc ? { parent: root, offset: slots[path[1]].offset, dur: 0 } : { ...slots[root] };
    const changes = new Map(late.map((i) => [i, { ...slots[i], parent: target.parent, offset: target.offset }]));
    advice.push({
      kind: isDoc ? "preload" : "start-with-import",
      nodes: late,
      urls: late.map((i) => nodes[i].url),
      ...(!isDoc && nodes[late[0]].site ? { site: nodes[late[0]].site } : {}),
      estimatedMs: saving(changes),
    });
  }

  return advice
    .filter(
      (a) =>
        a.estimatedMs >= WATERFALL_THRESHOLDS.minAdviceMs ||
        (a.kind === "batch" && a.urls.length >= WATERFALL_THRESHOLDS.batchMinRequests),
    )
    .sort((a, b) => b.estimatedMs - a.estimatedMs);
}

function siteOf(reqs: readonly NetReq[], run: readonly number[], loop: boolean): { site?: string } {
  const init = reqs[run[0]].initiator;
  if (!init?.url) return {};
  const fn = init.fn ?? "(anonymous)";
  const lines = run.map((i) => reqs[i].initiator?.line).filter((l): l is number => l !== undefined);
  if (lines.length === 0) return { site: `${fn}  ${shortenUrl(init.url)}` };
  const span = loop ? `${lines[0]}` : `${Math.min(...lines)}-${Math.max(...lines)}`;
  return { site: `${fn}  ${shortenUrl(init.url)}:${span}` };
}

function siteOfInitiator(init: Initiator | undefined): { site?: string } {
  if (!init?.url) return init?.frame ? { site: init.frame } : {};
  const at = `${shortenUrl(init.url)}${init.line !== undefined ? `:${init.line}` : ""}`;
  return { site: init.fn !== undefined ? `${init.fn}  ${at}` : at };
}

/** Critical-path entries a span keeps; `depth` still counts them all. */
export const SPAN_WATERFALL_PATH_MAX = 15;

/** A span's waterfall as the report carries it: the critical path and the advice, not every request. */
export interface SpanWaterfall {
  criticalMs: number;
  depth: number;
  /** the critical path from its root, up to `SPAN_WATERFALL_PATH_MAX` entries */
  path: Array<{
    url: string;
    type: string;
    /** from the span start (ms), as `SpanNetwork.requests` */
    startOffsetMs: number;
    durationMs: number;
    unfinished?: true;
    edge?: WaterfallEdge;
    gapMs?: number;
    site?: string;
  }>;
  advice: Array<Omit<WaterfallAdvice, "nodes">>;
}

/**
 * The report form of a span's waterfall (built with the span start as
 * origin); undefined when no request waited for another past the first
 * wave and there is no advice: a page and one parallel wave says nothing
 * `waves` does not.
 */
export function toSpanWaterfall(w: Waterfall): SpanWaterfall | undefined {
  if (w.depth < 3 && w.advice.length === 0) return undefined;
  return {
    criticalMs: w.criticalMs,
    depth: w.depth,
    path: w.criticalPath.slice(0, SPAN_WATERFALL_PATH_MAX).map((i) => {
      const n = w.nodes[i];
      return {
        url: n.url,
        type: n.type,
        startOffsetMs: n.startMs,
        durationMs: round(n.endMs - n.startMs),
        ...(n.unfinished ? { unfinished: true as const } : {}),
        ...(n.edge ? { edge: n.edge } : {}),
        ...(n.gapMs !== undefined ? { gapMs: n.gapMs } : {}),
        ...(n.site ? { site: n.site } : {}),
      };
    }),
    advice: w.advice.map(({ nodes: _nodes, ...a }) => a),
  };
}

/**
 * Whether `run[k]`'s URL carries a value that an earlier answer of the run
 * had and no earlier URL of the run did: the request needed that answer. A
 * value the code already had (an id in the first request's URL) proves nothing.
 */
function dataFlows(reqs: readonly NetReq[], run: readonly number[], k: number): boolean {
  const had = new Set(run.slice(0, k).flatMap((i) => reqs[i].responseValueHashes ?? []));
  if (had.size === 0) return false;
  const known = new Set(run.slice(0, k).flatMap((i) => urlTokens(reqs[i].url)));
  return urlTokens(reqs[run[k]].url).some((t) => !known.has(t) && had.has(valueHash(t)));
}

/** Path segments and query values of a URL, decoded; the ones a value can travel in. */
export function urlTokens(url: string): string[] {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return [];
  }
  const decode = (s: string) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const out = [...u.pathname.split("/").map(decode), ...u.searchParams.values()];
  return out.filter((t) => t.length >= MIN_VALUE_LENGTH && t.length <= MAX_VALUE_LENGTH);
}

const MIN_VALUE_LENGTH = 2;
const MAX_VALUE_LENGTH = 128;
/** Leaves read from one answer; a bigger answer is left unread. */
const MAX_VALUES = 1000;

/** FNV-1a 32-bit of a string: a value's stand-in, so answers' values are never kept. */
export function valueHash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Sorted distinct hashes of the values a URL could carry. */
export function valueHashes(values: Iterable<string>): number[] {
  const out = new Set<number>();
  for (const v of values) if (v.length >= MIN_VALUE_LENGTH && v.length <= MAX_VALUE_LENGTH) out.add(valueHash(v));
  return [...out].sort((a, b) => a - b);
}

/**
 * The hashes of a JSON answer's string and number leaves (what
 * `NetReq.responseValueHashes` holds); undefined when the body is not JSON or
 * has more than `MAX_VALUES` leaves. Partial hashes would read as "no later
 * URL uses this answer" and turn a dependent chain into `parallelize` advice.
 */
export function jsonValueHashes(body: string): number[] | undefined {
  let doc: unknown;
  try {
    doc = JSON.parse(body);
  } catch {
    return undefined;
  }
  const values: string[] = [];
  const stack: unknown[] = [doc];
  while (stack.length > 0 && values.length < MAX_VALUES) {
    const v = stack.pop();
    if (typeof v === "string") values.push(v);
    else if (typeof v === "number" && Number.isFinite(v)) values.push(String(v));
    else if (Array.isArray(v)) stack.push(...v);
    else if (v && typeof v === "object") stack.push(...Object.values(v));
  }
  if (stack.length > 0) return undefined;
  return valueHashes(values);
}
