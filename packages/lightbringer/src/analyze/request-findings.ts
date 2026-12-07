// Network findings from per-request CDP detail: why a request was scheduled
// late or where its server time went. Pure: reads NetReq records.
import { inEpochWindow, round, type EpochWindow } from "./util";
import type { NetReq } from "./network";
import { finalPriority, isBelowHigh, queuedInterval, requestPhases, type ServerTimingEntry } from "./request-detail";

/** A queue longer than this (ms) on an HTTP/1.x origin is a finding candidate. */
export const QUEUE_FINDING_MS = 50;
/** Chromium's per-host connection limit for HTTP/1.x. */
export const HTTP1_CONNECTIONS_PER_HOST = 6;
/** Entries kept per list finding. */
const FINDINGS_LIMIT = 5;

/** (a) The LCP image was requested below High priority. */
export interface LowPriorityLcp {
  /** the request's (last-hop) URL */
  url: string;
  /** the chain's first `requestWillBeSent` initialPriority */
  initialPriority: string;
  /** after any `resourceChangedPriority` */
  finalPriority: string;
  /** served from cache this run: the priority cost nothing here, but still applies to a cold load */
  fromCache?: true;
}

/** (b) A request that waited for a connection behind HTTP/1.x's per-host limit. */
export interface QueuedRequest {
  url: string;
  /**
   * the span the request started in (on a boundary two spans share, the
   * earlier one); absent when it started outside every span
   */
  span?: string;
  origin: string;
  protocol: string;
  queueMs: number;
  /** most other requests to the origin holding a connection at once during the queue */
  inFlight: number;
}

/** (c) A request's server time, split by its `Server-Timing`. */
export interface ServerTimeSplit {
  url: string;
  /**
   * the span the request started in (on a boundary two spans share, the
   * earlier one); absent when it started outside every span
   */
  span?: string;
  /** start until loadingFinished or loadingFailed; absent while unfinished */
  durationMs?: number;
  /** request sent until first header byte, when CDP timing is known */
  waitMs?: number;
  serverTiming: ServerTimingEntry[];
}

export interface NetworkFindings {
  lcpLowPriority?: LowPriorityLcp;
  /** longest queue first, at most 5 */
  connectionQueued?: QueuedRequest[];
  /**
   * longest server wait (`waitMs`) first, then those without CDP timing by
   * total duration; at most 5, over requests that carried Server-Timing,
   * failed or unfinished ones included
   */
  serverTime?: ServerTimeSplit[];
}

/**
 * The run's findings; undefined when there are none (the report then has no key).
 * `documentStart` is the last document's time origin (epoch ms), where its LCP load can start.
 * `spans` name the span each list entry's request started in.
 */
export function buildNetworkFindings(
  reqs: NetReq[],
  lcpUrl: string | undefined,
  documentStart?: number,
  spans: readonly SpanWindow[] = [],
): NetworkFindings | undefined {
  const lcp = lowPriorityLcp(reqs, lcpUrl, documentStart);
  const spanOf = (r: NetReq) => spans.find((s) => inEpochWindow(r.startEpochMs, s))?.name;
  const queued = connectionQueued(reqs, spanOf);
  const server = serverTime(reqs, spanOf);
  if (!lcp && queued.length === 0 && server.length === 0) return undefined;
  return {
    ...(lcp ? { lcpLowPriority: lcp } : {}),
    ...(queued.length > 0 ? { connectionQueued: queued } : {}),
    ...(server.length > 0 ? { serverTime: server } : {}),
  };
}

function lowPriorityLcp(reqs: NetReq[], lcpUrl: string | undefined, documentStart = -Infinity): LowPriorityLcp | undefined {
  if (!lcpUrl) return undefined;
  // CDP's request url carries no fragment (it is in urlFragment)
  const want = lcpUrl.split("#")[0];
  // the LCP url is the LAST document's; its load is that document's FIRST request
  // for it. A later request for the same url (a memory-cache re-mount, a fetch) is not.
  // The cut is the navigation start, not the commit: the outgoing page's request for
  // the same url in between would be taken (loaderId arrives with the navigation breakdown).
  const r = reqs.find((q) => q.startEpochMs >= documentStart && (q.url === want || q.firstUrl === want));
  if (!r?.initialPriority || !isBelowHigh(r.initialPriority)) return undefined;
  return {
    url: r.url,
    initialPriority: r.initialPriority,
    finalPriority: finalPriority(r) ?? r.initialPriority,
    ...(r.fromCache ? { fromCache: true as const } : {}),
  };
}

const isHttp1 = (protocol: string | undefined) => protocol != null && /^http\/1(\.[01])?$/i.test(protocol);

/** The origin of an http(s) URL — only those take a pooled connection; undefined otherwise (blob:, data:, unparsable). */
function originOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

/** A span's name and window (epoch ms), as the report's spans carry them. */
export type SpanWindow = EpochWindow & { name: string };

type SpanOf = (r: NetReq) => string | undefined;

/** `{ span }` when the request started inside a span, else nothing (the key stays absent). */
const spanField = (spanOf: SpanOf, r: NetReq) => {
  const span = spanOf(r);
  return span != null ? { span } : {};
};

function connectionQueued(reqs: NetReq[], spanOf: SpanOf): QueuedRequest[] {
  const origins = new Map<NetReq, string | undefined>();
  const originOfReq = (r: NetReq) => {
    if (!origins.has(r)) origins.set(r, originOf(r.url));
    return origins.get(r);
  };
  const out: QueuedRequest[] = [];
  for (const r of reqs) {
    // a cache hit takes no socket from the pool
    if (r.fromCache || !r.timing || !isHttp1(r.protocol)) continue;
    const q = queuedInterval(r);
    if (!q) continue;
    // A Playwright route can hold the request before CDP's network timing starts.
    const queueStart = r.startEpochMs + Math.max(0, (r.timing.requestTime - r.startMono) * 1000);
    const queueMs = q[1] - queueStart;
    if (queueMs <= QUEUE_FINDING_MS) continue;
    const origin = originOfReq(r);
    if (!origin) continue;
    const others: Array<[number, number]> = [];
    for (const o of reqs) {
      if (o === r || o.fromCache || originOfReq(o) !== origin) continue;
      // another request holds a connection only once it leaves its own queue;
      // without CDP timing, count it from its start
      others.push([queuedInterval(o)?.[1] ?? o.startEpochMs, o.endEpochMs ?? o.failedEpochMs ?? Infinity]);
    }
    // the peak, not the count when the queue ends: the queue ends because a
    // socket was just freed, so that count reads 5 with a full pool
    const inFlight = peakOverlap([queueStart, q[1]], others);
    if (inFlight < HTTP1_CONNECTIONS_PER_HOST) continue;
    out.push({ url: r.url, ...spanField(spanOf, r), origin, protocol: r.protocol!, queueMs: round(queueMs), inFlight });
  }
  return out.sort((a, b) => b.queueMs - a.queueMs).slice(0, FINDINGS_LIMIT);
}

/** The most of `intervals` running at once inside `[from, to]`. */
export function peakOverlap([from, to]: [number, number], intervals: Array<[number, number]>): number {
  const edges: Array<[number, number]> = [];
  for (const [s, e] of intervals) {
    const a = Math.max(s, from);
    const b = Math.min(e, to);
    if (b <= a) continue;
    edges.push([a, 1], [b, -1]);
  }
  // at the same instant an end comes before a start
  edges.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let running = 0;
  let peak = 0;
  for (const [, d] of edges) {
    running += d;
    peak = Math.max(peak, running);
  }
  return peak;
}

function serverTime(reqs: NetReq[], spanOf: SpanOf): ServerTimeSplit[] {
  const out: ServerTimeSplit[] = [];
  for (const r of reqs) {
    if (!r.serverTiming?.length) continue;
    const waitMs = requestPhases(r)?.waitMs;
    const end = r.endEpochMs ?? r.failedEpochMs;
    out.push({
      url: r.url,
      ...spanField(spanOf, r),
      ...(end != null ? { durationMs: round(end - r.startEpochMs) } : {}),
      ...(waitMs != null ? { waitMs } : {}),
      serverTiming: r.serverTiming,
    });
  }
  return out
    .sort(
      (a, b) =>
        Number(a.waitMs == null) - Number(b.waitMs == null) ||
        (b.waitMs ?? 0) - (a.waitMs ?? 0) ||
        (b.durationMs ?? -1) - (a.durationMs ?? -1),
    )
    .slice(0, FINDINGS_LIMIT);
}
