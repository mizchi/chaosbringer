// Network analysis: CDP Network.* records → per-span / scenario network breakdown
// (bytes, busy time, waterfall depth, third-party slice, request initiators).
// Pure: consumes plain NetReq records produced by the capture layer.
import { requestDetail, type CdpResourceTiming, type RequestDetail, type ServerTimingEntry } from "./request-detail";
import { round, type EpochWindow } from "./util";
import { buildWaterfall, toSpanWaterfall, type SpanWaterfall } from "./waterfall";

/**
 * What triggered a request (CDP `Network.requestWillBeSent.initiator`). The
 * network-side analogue of the CPU drilldown: when a span's waterfall is deep,
 * this points at the code (or the parser) that issued the requests.
 */
export interface Initiator {
  /** script | parser | preload | preflight | other */
  type: string;
  /** best-effort triggering site: "functionName  url:line" (script) or "url:line" (parser) */
  frame?: string;
  /**
   * The script that issued the request (its topmost stack frame with a URL),
   * or for a parser / import the document, stylesheet or module that named it.
   * The waterfall graph links a request to the request that delivered this URL.
   */
  url?: string;
  /** 1-based line in `url` */
  line?: number;
  /** function name of the issuing frame; "(anonymous)" for an unnamed one */
  fn?: string;
  /**
   * Description of the async parent stack (`await`, `Promise.then`, …).
   * CDP sends it only while async call stacks are on (`Debugger.setAsyncCallStackDepth`).
   */
  async?: string;
}

/** Requests grouped by what issued them (heaviest first, by request count). */
export interface InitiatorStat {
  frame: string;
  type: string;
  requestCount: number;
  encodedKB: number;
}

/**
 * Cost a span incurs from third-party origins (analytics, tag managers, ad
 * tech, embedded widgets) — anything served from a registrable domain other
 * than the page's own. This is the "weight emitted by non-application scripts":
 * bytes the app didn't ship and network time it didn't ask for. CPU spent by
 * third-party scripts is attributed separately by the drilldown (PERF_TRACE),
 * which classifies CPU-profiler frames by their script URL host.
 */
export interface ThirdPartyBreakdown {
  requestCount: number;
  encodedKB: number;
  /** wall time third-party requests kept the network busy (union of intervals, ms) */
  busyMs: number;
  /** per registrable-domain breakdown, heaviest first (by bytes) */
  byDomain: Array<{
    domain: string;
    requestCount: number;
    encodedKB: number;
    busyMs: number;
  }>;
}

/** Network breakdown of a span (network bottleneck analysis). */
/**
 * A span's network. A request belongs to the span it STARTED in:
 * `requestCount`, `encodedKB`, `waves`, `thirdParty`, `byInitiator` and
 * `requests` cover only those (a request is never counted in two
 * non-overlapping spans). `busyMs` is the one exception: it is how long the
 * network was busy inside the window, so a request an earlier span fired that
 * is still running adds its clipped overlap there.
 */
export interface SpanNetwork {
  /** requests that started inside the span */
  requestCount: number;
  /** bytes of the requests that started inside the span (a request with no response yet counts 0) */
  encodedKB: number;
  /**
   * Wall time the network was busy during the span (union of the overlapping
   * requests' intervals, clipped to the span, ms), including requests started
   * before it.
   */
  busyMs: number;
  /** Waterfall waves = approximate depth of serial dependency. 1 = one parallel wave. Over the span's own requests. */
  waves: number;
  /**
   * How many of the span's own requests went to an endpoint (origin + path,
   * query dropped) the page was already polling when the span began: one
   * polled around the span (see `foregroundWaves`) with at least 3 of its
   * poll's requests started in the 5 s before the span's start, within its
   * document. At most the share that poll's rate before the span accounts
   * for over the span (rate × duration, rounded up, + 1) is counted, so a
   * step that fires an endpoint far faster than it was being polled keeps
   * the excess as its own. A step that starts a poll does not count it:
   * nothing was polling before it. Nor does a step that follows a burst to
   * the same endpoint (a load's parallel queries, an earlier click's): a
   * burst does not repeat as a poll does. Absent when 0.
   */
  backgroundRequests?: number;
  /**
   * `waves` without the requests to endpoints polled around the span: ones
   * with at least 3 requests that each repeat the previous one as a poll
   * does (each started after the one before was over, and either 30 ms or
   * more after it, for the same URL, or after one held open 1 s or more)
   * within one step, from 5 s before the span to 5 s after it, within its
   * document. A request of a batch (more than 4 requests to the endpoint
   * fired together) does not repeat one of the batch before it, and a few
   * URLs each refetched once at once, with no timer between any two
   * requests, are no retry loop. A request that each step fires again only repeats across
   * steps (no step started between a repeat and the request it repeats),
   * so it is not a poll.
   * It is the dependency depth of what the span itself fetched, with a
   * poll's requests (each its own wave) left out; a chain of pages of one
   * endpoint, each fetched as the last one answers, stays in. Absent when
   * no such request started in the span (it would equal `waves`).
   */
  foregroundWaves?: number;
  /** subset of this span's network attributable to third-party origins */
  thirdParty: ThirdPartyBreakdown;
  /** requests grouped by what issued them (top issuers first); over ALL requests */
  byInitiator: InitiatorStat[];
  /**
   * When the span's own work on the network was done: ms from the span start
   * until the last request that STARTED in the span finished (max of
   * `startOffsetMs + durationMs` over them; a failed / aborted request counts
   * at the time it failed), computed over every such request, not only the
   * capped `requests` list. It can exceed `durationMs` — a click
   * that fires a fetch and is not waited for (`networkidle` returns before the
   * fetch settles) closes in a few ms while its request runs on — and can be
   * less than it. `max(durationMs, settledMs)` is then "how long until this
   * step's own work finished". Absent when the span started no request, or
   * when none of its requests is over yet.
   */
  settledMs?: number;
  /**
   * true when some request that started in the span was still running when
   * the report was built (neither finished nor failed). Those requests have
   * no known end and are left out of `settledMs` rather than given an
   * invented one, so `settledMs` is then a lower bound (or absent, when no
   * request of the span was over).
   */
  settledUnfinished?: true;
  /**
   * The span's own requests, polled ones left out, as a dependency graph:
   * its critical path and what would shorten it (analyze/waterfall). Absent
   * when no request waited for another past the first wave.
   */
  waterfall?: SpanWaterfall;
  /**
   * Each entry also carries the request's RequestDetail (timing phases,
   * protocol, priority, Early Hints, Server-Timing), each key absent without
   * data.
   */
  requests: Array<{
    url: string;
    type: string;
    /** start offset relative to the span start (ms); never negative */
    startOffsetMs: number;
    /**
     * start to response end (ms), even past the span's end; for a `failed`
     * request, start to the failure; 0 when `unfinished`
     */
    durationMs: number;
    /**
     * true when the request was still in flight when the report was built:
     * no response and no failure recorded, so `durationMs` 0 is unknown.
     */
    unfinished?: true;
    /**
     * true when the request failed or was aborted (CDP `loadingFailed`)
     * instead of completing; `durationMs` runs to the failure. A request held
     * open until a timeout fails it is the slowest of its span, and keeping it
     * at 0 put it at the bottom of the slowest-first list, past the cap.
     */
    failed?: true;
    kb: number;
    /** true if served from a registrable domain other than the page's */
    thirdParty: boolean;
    /** what triggered the request (code / parser), best-effort */
    initiator?: Initiator;
    /**
     * true when the request went to an endpoint polled around the span (see
     * `foregroundWaves`): a poll repeating its URL, not a duplicate fetch
     */
    polled?: true;
  } & RequestDetail>;
}

export interface NetworkReport {
  totalRequests: number;
  totalEncodedKB: number;
  byType: Record<string, { count: number; encodedKB: number }>;
  slowest: Array<{ url: string; type: string; durationMs: number; kb: number }>;
  /** scenario-wide third-party total (bytes/requests the app didn't ship) */
  thirdParty: ThirdPartyBreakdown;
  /** scenario-wide request issuers (which code / parser issued the most requests) */
  byInitiator: InitiatorStat[];
  /** requests served from cache (disk / memory / prefetch / SW) — no network fetch */
  fromCacheCount: number;
}

/**
 * One captured network request, in epoch ms. Produced by the CDP capture layer
 * (capture.startNetworkCapture) and consumed by the builders below; the record
 * contract lives with the analysis that reads it.
 */
export interface NetReq {
  url: string;
  type: string;
  startMono: number;
  startEpochMs: number;
  endEpochMs?: number;
  /**
   * When the request failed or was aborted (CDP `loadingFailed`), for a
   * request that never finished. Only `settledMs` reads it: the request is
   * over, though `endEpochMs` stays unset and its detail entry stays
   * `unfinished`.
   */
  failedEpochMs?: number;
  encoded?: number;
  /** The response's MIME type (CDP `Response.mimeType`); "" when the server sent none. */
  mimeType?: string;
  initiator?: Initiator;
  /**
   * Hashes of the string and number values in a small JSON answer to a
   * Fetch / XHR (analyze/waterfall `jsonValueHashes`): the waterfall checks
   * whether a later request's URL carries one. The values are not kept.
   * Absent when the answer was not read (not JSON, too big, not a fetch).
   */
  responseValueHashes?: number[];
  /** served from disk / memory / prefetch / service-worker cache (no network fetch) */
  fromCache?: boolean;
  /** CDP Response.timing of the last hop, raw; phases are derived at report time (request-detail) */
  timing?: CdpResourceTiming;
  /** CDP Response.connectionReused (true only) */
  connectionReused?: true;
  /** CDP Response.protocol */
  protocol?: string;
  /** `request.initialPriority` of the chain's first `requestWillBeSent` */
  initialPriority?: string;
  /** latest priority: the last hop's initialPriority, then `resourceChangedPriority` */
  priority?: string;
  /** the chain's first hop URL; set only when it redirected (attribution stays last-hop) */
  firstUrl?: string;
  /** a 103 Early Hints response arrived (`responseReceivedEarlyHints`) */
  earlyHints?: true;
  /** parsed `Server-Timing` of the response; set only when non-empty */
  serverTiming?: ServerTimingEntry[];
  /** CDP Response.status of the last hop */
  status?: number;
  /** CDP Response.connectionId */
  connectionId?: number;
  /**
   * Hops the server answered with a redirect before the last one; set only
   * when there was one. A hop the browser made itself (an HSTS upgrade) is
   * not counted.
   */
  redirectCount?: number;
  /** from the first hop's start to the last hop's start (ms); set with `redirectCount` */
  redirectMs?: number;
  // The caching and compression headers, lowercased, read only from a
  // response this run fetched (as `serverTiming`): a cache hit replays the
  // original load's headers.
  /** `Content-Encoding` */
  contentEncoding?: string;
  /** `Cache-Control` */
  cacheControl?: string;
  /** an `Expires` header was sent */
  cacheExpires?: true;
  /** an `ETag` or `Last-Modified` was sent: the response can be revalidated */
  cacheValidator?: true;
  /**
   * a Document request of the page's main frame (on the page's own target, for
   * the frame `Page.getFrameTree` named at capture start); iframe and OOPIF
   * documents never carry it
   */
  mainFrame?: true;
  /** CDP's loaderId of a main-frame navigation request */
  loaderId?: string;
  /** `Page.backForwardCacheNotUsed` for this navigation: why it was not restored from the bfcache */
  bfcacheNotUsed?: BfcacheReason[];
}

/** One of `Page.backForwardCacheNotUsed`'s explanations. */
export interface BfcacheReason {
  /** e.g. `UnloadHandlerExistsInMainFrame` */
  reason: string;
  /** `SupportPending`, `PageSupportNeeded` or `Circumstantial` */
  type: string;
}

/** CDP initiator shape (only the fields we read). */
export interface CdpInitiator {
  type?: string;
  url?: string;
  lineNumber?: number;
  stack?: {
    callFrames?: Array<{
      functionName?: string;
      url?: string;
      lineNumber?: number;
    }>;
    parent?: { description?: string };
  };
}

/** Max per-request detail entries kept per span (slowest-first); counts/bytes are full. */
const REQUESTS_PER_SPAN_LIMIT = 20;

// First-party vs third-party classification by registrable domain.
// Not a full Public Suffix List — a compact set of common multi-label suffixes
// keeps "third party" honest on typical hosts without bundling the PSL. A
// request is first-party when its registrable domain equals the page's.
const MULTI_PART_SUFFIXES = new Set([
  "co.uk", "gov.uk", "ac.uk", "org.uk", "co.jp", "ne.jp", "or.jp", "go.jp",
  "ac.jp", "co.kr", "co.in", "co.nz", "co.za", "com.au", "com.br", "com.cn",
  "com.tw", "com.hk", "com.sg", "com.mx",
]);

/** Trim the origin off a URL for compact display (mirrors the drilldown). */
export function shortenUrl(url: string): string {
  if (url.startsWith("data:")) {
    const comma = url.indexOf(",");
    return `${url.slice(0, comma > 0 ? Math.min(comma, 40) : 40)}…`;
  }
  return stripOrigin(url, 60, "sliced");
}

/**
 * Drop the scheme+host and truncate to `max` chars. When nothing is left (a
 * bare origin like "https://a.test", or an empty url), fall back to '' ("none"), the whole url ("url") or its first `max` chars
 * ("sliced") — each caller keeps its historical output. Internal: not
 * re-exported from analyze/index.ts.
 */
export function stripOrigin(
  url: string,
  max: number,
  fallback: "none" | "url" | "sliced",
): string {
  const path = url.replace(/^https?:\/\/[^/]+/, "").slice(0, max);
  if (path) return path;
  return fallback === "url" ? url : fallback === "sliced" ? url.slice(0, max) : "";
}

/** Reduce a CDP initiator to a type + a single best-effort triggering frame. */
export function summarizeInitiator(
  init: CdpInitiator | undefined,
): Initiator | undefined {
  if (!init) return undefined;
  const type = init.type ?? "other";
  const frames = init.stack?.callFrames ?? [];
  // the topmost frame with a script URL is the code that issued the request
  const top = frames.find((f) => f.url) ?? frames[0];
  const async = init.stack?.parent?.description;
  if (top) {
    const fn = top.functionName || "(anonymous)";
    const line = (top.lineNumber ?? 0) + 1;
    const loc = top.url ? `${shortenUrl(top.url)}:${line}` : "";
    return {
      type,
      frame: `${fn}  ${loc}`.trim(),
      ...(top.url ? { url: top.url, line } : {}),
      fn,
      ...(async ? { async } : {}),
    };
  }
  // parser-inserted (e.g. <img>/<script src>, @import, a static module
  // import): initiator.url is the document, stylesheet or module that named it
  if (init.url) {
    const loc = init.lineNumber != null ? `:${init.lineNumber + 1}` : "";
    return {
      type,
      frame: `${shortenUrl(init.url)}${loc}`,
      url: init.url,
      ...(init.lineNumber != null ? { line: init.lineNumber + 1 } : {}),
    };
  }
  return { type };
}

export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null; // data:, blob:, about: — treated as first-party (inline)
  }
}

/** Registrable domain (eTLD+1), best-effort. IPs and bare hosts pass through. */
export function registrableDomain(host: string): string {
  if (host.includes(":")) return host; // IPv6
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return host; // IPv4
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const last2 = parts.slice(-2).join(".");
  return MULTI_PART_SUFFIXES.has(last2) ? parts.slice(-3).join(".") : last2;
}

/** Registrable domain of a URL; null for a URL without a host. Internal. */
export function domainOfUrl(url: string): string | null {
  const h = hostOf(url);
  return h ? registrableDomain(h) : null;
}

export function isThirdParty(reqUrl: string, firstPartyDomain: string): boolean {
  const h = hostOf(reqUrl);
  if (!h || !firstPartyDomain) return false;
  return registrableDomain(h) !== firstPartyDomain;
}

/** Length of the union of intervals. Used for network busy time. */
export function unionLength(intervals: Array<[number, number]>): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    if (s > curEnd) {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    } else if (e > curEnd) {
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return total;
}

/**
 * Number of waterfall waves = approximate serial dependency depth. Scans request
 * intervals in start order; a request that starts after the running wave's max
 * end time begins a new wave. 1 = fully parallel, higher = deeper fetch chains.
 */
export function countWaves(intervals: Array<[number, number]>): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let waves = 1;
  let waveEnd = sorted[0][1];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    if (s > waveEnd) {
      waves += 1;
      waveEnd = e;
    } else {
      waveEnd = Math.max(waveEnd, e);
    }
  }
  return waves;
}

/** Aggregate the third-party slice of a set of network records. */
export function buildThirdParty(
  records: Array<{ url: string; encodedKB: number; interval?: [number, number] }>,
  firstPartyDomain: string,
): ThirdPartyBreakdown {
  const byDomain = new Map<
    string,
    { requestCount: number; encodedKB: number; intervals: Array<[number, number]> }
  >();
  const allIntervals: Array<[number, number]> = [];
  let requestCount = 0;
  let encodedKB = 0;
  for (const r of records) {
    if (!isThirdParty(r.url, firstPartyDomain)) continue;
    const host = hostOf(r.url);
    if (!host) continue;
    const domain = registrableDomain(host);
    const bucket =
      byDomain.get(domain) ??
      byDomain.set(domain, { requestCount: 0, encodedKB: 0, intervals: [] }).get(domain)!;
    bucket.requestCount += 1;
    bucket.encodedKB += r.encodedKB;
    requestCount += 1;
    encodedKB += r.encodedKB;
    if (r.interval) {
      bucket.intervals.push(r.interval);
      allIntervals.push(r.interval);
    }
  }
  return {
    requestCount,
    encodedKB: round(encodedKB),
    busyMs: round(unionLength(allIntervals)),
    byDomain: [...byDomain.entries()]
      .map(([domain, v]) => ({
        domain,
        requestCount: v.requestCount,
        encodedKB: round(v.encodedKB),
        busyMs: round(unionLength(v.intervals)),
      }))
      .sort((a, b) => b.encodedKB - a.encodedKB),
  };
}

/** Aggregate requests by their initiator frame (top issuers first, by count). */
export function buildInitiators(
  records: Array<{ initiator?: Initiator; encodedKB: number }>,
): InitiatorStat[] {
  const by = new Map<string, InitiatorStat>();
  for (const r of records) {
    if (!r.initiator) continue;
    const frame = r.initiator.frame ?? `(${r.initiator.type})`;
    const bucket =
      by.get(frame) ??
      by.set(frame, { frame, type: r.initiator.type, requestCount: 0, encodedKB: 0 }).get(frame)!;
    bucket.requestCount += 1;
    bucket.encodedKB += r.encodedKB;
  }
  return [...by.values()]
    .map((s) => ({ ...s, encodedKB: round(s.encodedKB) }))
    .sort((a, b) => b.requestCount - a.requestCount || b.encodedKB - a.encodedKB)
    .slice(0, 8);
}

export function buildGlobalNetwork(
  reqs: NetReq[],
  firstPartyDomain: string,
): NetworkReport {
  const byType: NetworkReport["byType"] = {};
  let totalEncoded = 0;
  const finished: NetworkReport["slowest"] = [];
  const tpRecords: Array<{
    url: string;
    encodedKB: number;
    interval?: [number, number];
    initiator?: Initiator;
  }> = [];
  for (const r of reqs) {
    const encoded = r.encoded ?? 0;
    totalEncoded += encoded;
    const bucket = (byType[r.type] ??= { count: 0, encodedKB: 0 });
    bucket.count += 1;
    bucket.encodedKB += encoded / 1024;
    if (r.endEpochMs != null) {
      finished.push({
        url: r.url,
        type: r.type,
        durationMs: round(r.endEpochMs - r.startEpochMs),
        kb: round(encoded / 1024),
      });
    }
    tpRecords.push({
      url: r.url,
      encodedKB: encoded / 1024,
      interval:
        r.endEpochMs != null ? [r.startEpochMs, r.endEpochMs] : undefined,
      initiator: r.initiator,
    });
  }
  for (const b of Object.values(byType)) b.encodedKB = round(b.encodedKB);
  finished.sort((a, b) => b.durationMs - a.durationMs);
  return {
    totalRequests: reqs.length,
    totalEncodedKB: round(totalEncoded / 1024),
    byType,
    slowest: finished.slice(0, 8),
    thirdParty: buildThirdParty(tpRecords, firstPartyDomain),
    byInitiator: buildInitiators(tpRecords),
    fromCacheCount: reqs.filter((r) => r.fromCache).length,
  };
}

/**
 * The look-around window and request count that make an endpoint a
 * background poll for a span: this many repeats within one step, looked for
 * this long before the span (and, for `foregroundWaves`, after it), and this
 * many of its requests before the span for `backgroundRequests`. 5 s matches
 * the crawler's never-idle streak.
 */
const POLL_WINDOW_MS = 5000;
const POLL_MIN_REQUESTS = 3;

const endpointCache = new WeakMap<NetReq, string>();
/** origin + path, query and hash dropped: a poll's cache-buster still names one endpoint. */
function endpointOf(r: NetReq): string {
  let key = endpointCache.get(r);
  if (key == null) {
    key = r.url.split(/[?#]/, 1)[0] ?? r.url;
    endpointCache.set(r, key);
  }
  return key;
}

/**
 * A request repeats the endpoint's previous one, the way a poll does, when it
 * started after that one was over and: at least {@link POLL_GAP_MS} after it
 * (a timer between them, not a chain that fetches the next page as soon as
 * the last one answers), or for the same URL (a retry loop, a long-poll that
 * reconnects at once), or after one held open {@link LONG_POLL_MS} or more (a
 * long-poll with a new cursor each time).
 */
const POLL_GAP_MS = 30;
const LONG_POLL_MS = 1000;
/**
 * What a poll is made of: the requests a script issues (CDP resource types
 * of fetch, XHR, `sendBeacon` and EventSource). A page's scripts, images or
 * iframes of one path with different queries (`?v=1`, `?v=2`) queue behind
 * each other on load and are not one.
 */
const POLL_TYPES = new Set(["Fetch", "XHR", "Ping", "EventSource"]);

/**
 * The most requests to one endpoint fired together that can be a poll's
 * tick: a timer that fetches a few things at once, or a few widgets on one
 * timer. More at once is a page's batch, and a batch fired after another
 * batch answered is a waterfall, not a poll's next tick.
 */
const POLL_TICK_MAX_REQUESTS = 4;

/** When request `r` was over (finished, or failed / aborted), unknown while it runs. */
function overOf(r: NetReq): number | undefined {
  return r.endEpochMs ?? r.failedEpochMs;
}

/**
 * How many requests to the endpoint each of `list`'s (sorted by start) was
 * fired together with, itself included: a request joins the group of the
 * one before while the first of the group's requests to end is not over yet,
 * so a long request does not take in every later one while it is open, and
 * none joins a group one of whose requests was still running at the end.
 */
function groupSizes(list: readonly NetReq[]): number[] {
  const sizes: number[] = [];
  let first = 0;
  let join: number | undefined;
  let open = false;
  for (let i = 0; i <= list.length; i++) {
    const r = list[i];
    if (r && i > first && !open && join != null && r.startEpochMs < join) {
      const over = overOf(r);
      if (over == null) open = true;
      else join = Math.min(join, over);
      continue;
    }
    for (let j = first; j < i; j++) sizes[j] = i - first;
    if (!r) break;
    first = i;
    join = overOf(r);
    open = join == null;
  }
  return sizes;
}

/**
 * How request `r` repeats `prev`, the endpoint's request that started just
 * before it, as a poll does (see {@link POLL_GAP_MS}): after a timer or a
 * long-poll (`"timer"`), or for the same URL at once (`"refetch"`). It does
 * not when it started before `prev` was over, or when both were fired in
 * batches of more than {@link POLL_TICK_MAX_REQUESTS} (`prevGroup` and
 * `group`, see {@link groupSizes}): batches fired one after another are a
 * waterfall, however long the gap between them.
 */
function repeats(prev: NetReq, r: NetReq, prevGroup: number, group: number): "timer" | "refetch" | undefined {
  const over = overOf(prev);
  if (over == null || r.startEpochMs < over) return undefined;
  if (prevGroup > POLL_TICK_MAX_REQUESTS && group > POLL_TICK_MAX_REQUESTS) return undefined;
  if (r.startEpochMs - over >= POLL_GAP_MS || over - prev.startEpochMs >= LONG_POLL_MS) return "timer";
  return r.url === prev.url ? "refetch" : undefined;
}

/**
 * The span's look-around: the endpoints polled around it, and per polled
 * endpoint its poll's requests in the window before the span (with the
 * earliest of them). An endpoint is polled when, from the window before the
 * span to the window after it, {@link POLL_MIN_REQUESTS} or more of its
 * requests each repeat the previous one (see {@link repeats}) within one
 * step: between two step starts (`stepStarts`, the span's own start always
 * among them), so no step began between a request and the one it repeats.
 * A timer repeats many times inside one 2 s step; a fetch that each of the
 * crawler's clicks runs again repeats only across them, and that is the
 * steps', not a poll. Batches of requests fired one after another repeat
 * nothing, and a step whose repeats are only refetches at once, each of a
 * different URL, is a few URLs each fetched twice, not a retry loop. The
 * windows stop at a navigation: a poll belongs to its document, and the
 * requests of the page before a load, or of the next page a click loaded,
 * are not this one's. A span that loaded a document has no "before" of its
 * own.
 */
function pollingAround(
  span: EpochWindow,
  reqs: NetReq[],
  documentStarts: readonly number[],
  stepStarts: readonly number[],
): { before: Map<string, { count: number; first: number }>; polled: Set<string> } {
  let from = span.startEpochMs - POLL_WINDOW_MS;
  let to = span.endEpochMs + POLL_WINDOW_MS;
  for (const t of documentStarts) {
    if (t <= span.startEpochMs) from = Math.max(from, t);
    else if (t <= span.endEpochMs) from = span.startEpochMs;
    else to = Math.min(to, t);
  }
  const byEndpoint = new Map<string, NetReq[]>();
  for (const r of reqs) {
    const t = r.startEpochMs;
    if (t < from || t >= to || !POLL_TYPES.has(r.type)) continue;
    const k = endpointOf(r);
    const list = byEndpoint.get(k);
    if (list) list.push(r);
    else byEndpoint.set(k, [r]);
  }
  const bounds = [...new Set([span.startEpochMs, ...stepStarts])]
    .filter((t) => t > from && t < to)
    .sort((a, b) => a - b);
  // Which step a request started in: how many step starts are at or before it.
  const stepOf = (t: number): number => {
    let n = 0;
    while (n < bounds.length && bounds[n]! <= t) n++;
    return n;
  };
  const before = new Map<string, { count: number; first: number }>();
  const polled = new Set<string>();
  for (const [k, list] of byEndpoint) {
    if (list.length <= POLL_MIN_REQUESTS) continue;
    list.sort((a, b) => a.startEpochMs - b.startEpochMs);
    const groups = groupSizes(list);
    // Per step: its repeats, how many of them follow a timer or a long-poll,
    // how many times each URL was refetched at once, and the requests that
    // take part in one.
    const steps = new Map<
      number,
      { repeats: number; timer: number; refetched: Map<string, number>; members: Set<NetReq> }
    >();
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1]!;
      const r = list[i]!;
      const step = stepOf(r.startEpochMs);
      if (stepOf(prev.startEpochMs) !== step) continue;
      const how = repeats(prev, r, groups[i - 1]!, groups[i]!);
      if (!how) continue;
      const s = steps.get(step) ?? { repeats: 0, timer: 0, refetched: new Map<string, number>(), members: new Set<NetReq>() };
      s.repeats += 1;
      if (how === "timer") s.timer += 1;
      else s.refetched.set(r.url, (s.refetched.get(r.url) ?? 0) + 1);
      s.members.add(prev).add(r);
      steps.set(step, s);
    }
    for (const s of steps.values()) {
      if (s.repeats < POLL_MIN_REQUESTS) continue;
      // A few URLs each fetched twice at once, with no timer anywhere: no retry loop.
      if (s.timer === 0 && [...s.refetched.values()].every((n) => n === 1)) continue;
      polled.add(k);
      // Only the poll's own requests make its rate before the span: a load's
      // parallel burst to the endpoint, or an earlier click's, is no poll.
      for (const r of s.members) {
        if (r.startEpochMs >= span.startEpochMs) continue;
        const b = before.get(k);
        if (b) {
          b.count += 1;
          b.first = Math.min(b.first, r.startEpochMs);
        } else before.set(k, { count: 1, first: r.startEpochMs });
      }
    }
  }
  return { before, polled };
}

export function buildSpanNetwork(
  span: EpochWindow,
  reqs: NetReq[],
  firstPartyDomain: string,
  /**
   * When each document of the page started (epoch ms, its `timeOrigin`): the
   * look-around windows of `backgroundRequests` / `foregroundWaves` stop at
   * them. Without them, requests of other documents can count as a poll.
   */
  documentStarts: readonly number[] = [],
  /**
   * When each step of the page started (epoch ms, the spans' starts): a
   * poll repeats within a step, so a request that each step fires again is
   * not one. Without them, only this span's own start splits the window.
   */
  stepStarts: readonly number[] = [],
): SpanNetwork {
  const intervals: Array<[number, number]> = [];
  const requests: SpanNetwork["requests"] = [];
  const tpRecords: Array<{
    url: string;
    encodedKB: number;
    interval?: [number, number];
    initiator?: Initiator;
  }> = [];
  // Requests that started inside the span, and so belong to it: waves (the
  // dependency depth of what the span fired) is counted over these only.
  const ownIntervals: Array<[number, number]> = [];
  let encoded = 0;
  // Latest end (epoch ms) of the span's own requests that are over (finished,
  // or failed / aborted); an own request still running at report time sets
  // `unsettled` instead of being given an invented end.
  let settledEnd: number | undefined;
  let unsettled = false;
  const around = pollingAround(span, reqs, documentStarts, stepStarts);
  // Polled endpoint → how many of the span's requests to it its poll's rate
  // before the span accounts for. The rate is over the stretch the window saw
  // (from the poll's first request in it), so a poll that began 1 s before
  // the span is not diluted over the full window.
  const durationMs = Math.max(0, span.endEpochMs - span.startEpochMs);
  const backgroundBudget = new Map<string, number>();
  for (const [k, b] of around.before) {
    if (b.count < POLL_MIN_REQUESTS) continue;
    const seenMs = Math.max(1, span.startEpochMs - b.first);
    backgroundBudget.set(k, Math.ceil((b.count / seenMs) * durationMs) + 1);
  }
  // Spent as the span's requests to each endpoint are seen: a step that fires
  // a burst on top of the poll keeps what exceeds the poll's rate as its own.
  let backgroundRequests = 0;
  const foregroundIntervals: Array<[number, number]> = [];
  let polledOwn = 0;
  // The span's own requests without the polled ones: what the waterfall graph reads.
  const foreground: NetReq[] = [];
  for (const r of reqs) {
    // A request with no response yet (still in flight, or failed / aborted:
    // capture only records `loadingFinished`) has no known end; it is a point.
    const end = r.endEpochMs ?? r.startEpochMs;
    if (r.startEpochMs > span.endEpochMs || end < span.startEpochMs) continue;
    const clipStart = Math.max(r.startEpochMs, span.startEpochMs);
    const clipEnd = Math.min(end, span.endEpochMs);
    const interval: [number, number] | undefined =
      clipEnd > clipStart ? [clipStart, clipEnd] : undefined;
    // busyMs is "how long the network was busy during this span", so every
    // overlapping request contributes its clipped interval, including one a
    // previous span fired that is still running.
    if (interval) intervals.push(interval);
    // Everything else attributes the request to the span that STARTED it.
    // Counting it in every span it overlaps (the pre-fix behaviour) listed a
    // slow request once per step it outlived: a click that fired nothing read
    // `requestCount: 2`, the "a step with no request stays at none" budget
    // broke, and a delay fault's cost landed on the clean spans after it.
    if (r.startEpochMs < span.startEpochMs) continue;
    if (interval) ownIntervals.push(interval);
    const endpoint = endpointOf(r);
    const polled = around.polled.has(endpoint);
    if (polled) polledOwn += 1;
    else {
      foreground.push(r);
      if (interval) foregroundIntervals.push(interval);
    }
    const left = backgroundBudget.get(endpoint) ?? 0;
    if (left > 0) {
      backgroundBudget.set(endpoint, left - 1);
      backgroundRequests += 1;
    }
    const over = r.endEpochMs ?? r.failedEpochMs;
    if (over == null) unsettled = true;
    else settledEnd = Math.max(settledEnd ?? over, over);
    encoded += r.encoded ?? 0;
    const tp = isThirdParty(r.url, firstPartyDomain);
    requests.push({
      url: r.url,
      type: r.type,
      startOffsetMs: round(r.startEpochMs - span.startEpochMs),
      durationMs: round((r.endEpochMs ?? r.failedEpochMs ?? r.startEpochMs) - r.startEpochMs),
      kb: round((r.encoded ?? 0) / 1024),
      thirdParty: tp,
      initiator: r.initiator,
      // durationMs 0 here is "no response recorded", not "instant".
      ...(r.endEpochMs == null && r.failedEpochMs == null ? { unfinished: true as const } : {}),
      ...(r.endEpochMs == null && r.failedEpochMs != null ? { failed: true as const } : {}),
      ...(polled ? { polled: true as const } : {}),
      ...requestDetail(r),
    });
    tpRecords.push({
      url: r.url,
      encodedKB: (r.encoded ?? 0) / 1024,
      interval,
      initiator: r.initiator,
    });
  }
  requests.sort((a, b) => b.durationMs - a.durationMs);
  // Cap the per-request detail list: a span on a request-heavy page can hold
  // hundreds of entries and bloat every report. Counts/bytes/busy/thirdParty
  // above are computed over all requests; only the (slowest-first) detail is cut.
  const requestCount = requests.length;
  return {
    requestCount,
    encodedKB: round(encoded / 1024),
    busyMs: round(unionLength(intervals)),
    waves: countWaves(ownIntervals),
    ...(backgroundRequests > 0 ? { backgroundRequests } : {}),
    ...(polledOwn > 0 ? { foregroundWaves: countWaves(foregroundIntervals) } : {}),
    thirdParty: buildThirdParty(tpRecords, firstPartyDomain),
    byInitiator: buildInitiators(tpRecords),
    // Over every own request, before the detail list below is capped.
    ...(settledEnd != null ? { settledMs: round(settledEnd - span.startEpochMs) } : {}),
    ...(unsettled ? { settledUnfinished: true as const } : {}),
    ...withWaterfall(foreground, span.startEpochMs),
    requests: requests.slice(0, REQUESTS_PER_SPAN_LIMIT),
  };
}

function withWaterfall(reqs: readonly NetReq[], originEpochMs: number): { waterfall?: SpanWaterfall } {
  const waterfall = toSpanWaterfall(buildWaterfall(reqs, originEpochMs));
  return waterfall ? { waterfall } : {};
}
