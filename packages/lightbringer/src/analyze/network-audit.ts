// Network audit: what CDP reported about how each response was delivered
// (connection setup and server wait, caching and compression headers,
// redirect hops) and the request findings → per-origin stats and network
// optimisation advice. Pure: reads NetReq records and NetworkFindings. The
// advice is data (kind, origin, what it costs now); the wording of a
// recommendation is the consumer's.
import { round } from "./util";
import type { NetReq } from "./network";
import { requestPhases, type RequestPhases } from "./request-detail";
import type { NetworkFindings } from "./request-findings";

/**
 * What a piece of advice proposes:
 * - `preconnect`: another origin whose first connection (DNS + TCP + TLS) was
 *   slow; `<link rel="preconnect">` opens it while the HTML is parsed.
 * - `http2`: requests that queued behind HTTP/1.x's per-host connection
 *   limit (the `connectionQueued` finding); HTTP/2 or HTTP/3 multiplexes them.
 * - `lcp-priority`: the LCP image was requested below High priority (the
 *   `lcpLowPriority` finding); `fetchpriority="high"` raises it.
 * - `cache-policy`: static files (script, style, font, image) fetched with no
 *   lifetime, a short one, `no-cache` or `no-store`: a repeat visit fetches
 *   or revalidates them again.
 * - `compression`: text responses sent without a content encoding.
 * - `redirect`: requests the server redirected before the final URL.
 * - `server-wait`: responses whose first byte came long after the request
 *   was sent.
 */
export type NetworkAdviceKind =
  | "preconnect"
  | "http2"
  | "lcp-priority"
  | "cache-policy"
  | "compression"
  | "redirect"
  | "server-wait";

export interface NetworkAdvice {
  kind: NetworkAdviceKind;
  /** the origin the advice is about (scheme + host + port) */
  origin: string;
  /** requests it covers */
  requestCount: number;
  /**
   * Measured time those requests spent on what the advice removes (ms): the
   * connection setup, the queueing, the redirect hops, the server wait, or
   * for `cache-policy` the whole request a repeat visit would skip. 0 for
   * `compression` and `lcp-priority`, which the run cannot price in time.
   */
  ms: number;
  /** transferred size of those requests (KB); 0 when the run did not record it */
  kb: number;
  /** the requests, worst first, up to `NETWORK_AUDIT_THRESHOLDS.urlsPerAdvice`; for `redirect` the URL first requested */
  urls: string[];
}

/** One origin's delivery, over the requests it answered from the network (cache hits left out). */
export interface OriginStat {
  origin: string;
  requestCount: number;
  /** protocols its responses came over, e.g. ["h2"] */
  protocols: string[];
  /** distinct connections its responses came over */
  connections: number;
  /** DNS + TCP + TLS time of the connections it opened (ms) */
  setupMs: number;
  /** median server wait (request sent → first byte, ms); absent when no response had timing */
  medianWaitMs?: number;
  encodedKB: number;
}

export interface NetworkAudit {
  /** busiest first (by requests), up to `NETWORK_AUDIT_THRESHOLDS.origins` */
  origins: OriginStat[];
  /** most time to save first, then most bytes */
  advice: NetworkAdvice[];
}

export const NETWORK_AUDIT_THRESHOLDS = {
  /** a first connection to another origin that took this long (DNS + TCP + TLS, ms) is worth a preconnect */
  preconnectSetupMs: 100,
  /** a static file's cache lifetime under this (s) is short */
  minCacheMaxAgeS: 3600,
  /** text responses under this transfer size (bytes) are not worth compressing */
  compressMinBytes: 2048,
  /** a server wait from this (ms) is slow */
  serverWaitMs: 500,
  urlsPerAdvice: 3,
  origins: 20,
} as const;

const T = NETWORK_AUDIT_THRESHOLDS;

/** CDP resource types whose responses are static files a long cache lifetime fits. */
const STATIC_TYPES = new Set(["Script", "Stylesheet", "Font", "Image"]);

const TEXT_MIME =
  /^(text\/|application\/(javascript|x-javascript|ecmascript|json|xml|manifest\+json|[\w.+-]*\+(json|xml))|image\/svg\+xml)/;

/** A request the network answered this run, with its derived phases. */
interface Fetched {
  r: NetReq;
  origin: string;
  phases?: RequestPhases;
}

export function auditNetwork(reqs: readonly NetReq[], findings: NetworkFindings = {}): NetworkAudit {
  // A status is recorded only from a response; without one (a request from
  // before the recorder kept it, in flight, failed) there is nothing to audit.
  const fetched: Fetched[] = [];
  for (const r of reqs) {
    const origin = originOf(r.url);
    if (r.fromCache || r.status === undefined || r.status === 0 || !origin) continue;
    fetched.push({ r, origin, phases: requestPhases(r) });
  }
  const byOrigin = groupBy(fetched, (f) => f.origin);
  // The page's own origins: a preconnect cannot start before the HTML that holds it.
  const documentOrigins = new Set(reqs.filter((r) => r.type === "Document").map((r) => originOf(r.url)));

  const advice: NetworkAdvice[] = [];
  for (const [origin, fs] of byOrigin) {
    const opened = fs.find((f) => !f.r.connectionReused && setupOf(f) > 0);
    if (!documentOrigins.has(origin) && opened && setupOf(opened) >= T.preconnectSetupMs) {
      advice.push({ ...make("preconnect", origin, [opened], setupOf), requestCount: fs.length });
    }

    const weakCache = fs.filter((f) => STATIC_TYPES.has(f.r.type) && f.r.status === 200 && weakCachePolicy(f.r));
    if (weakCache.length > 0) advice.push(make("cache-policy", origin, weakCache, (f) => durationOf(f.r)));

    const uncompressed = fs.filter(
      (f) =>
        f.r.status === 200 &&
        TEXT_MIME.test(f.r.mimeType ?? "") &&
        (f.r.encoded ?? 0) >= T.compressMinBytes &&
        (f.r.contentEncoding === undefined || f.r.contentEncoding === "identity"),
    );
    if (uncompressed.length > 0) advice.push(make("compression", origin, uncompressed, () => 0));

    const slow = fs.filter((f) => (f.phases?.waitMs ?? 0) >= T.serverWaitMs);
    if (slow.length > 0) advice.push(make("server-wait", origin, slow, (f) => f.phases!.waitMs!));
  }

  // Redirects are judged on every request that has them: a final hop
  // answered from cache still waited for the hops before it.
  const redirected = reqs.flatMap((r) => {
    const origin = originOf(r.url);
    return r.redirectCount && origin ? [{ r, origin } satisfies Fetched] : [];
  });
  for (const [origin, fs] of groupBy(redirected, (f) => f.origin)) {
    const a = make("redirect", origin, fs, (f) => f.r.redirectMs ?? 0);
    a.urls = [...fs]
      .sort((x, y) => (y.r.redirectMs ?? 0) - (x.r.redirectMs ?? 0))
      .slice(0, T.urlsPerAdvice)
      .map((f) => f.r.firstUrl ?? f.r.url);
    advice.push(a);
  }

  advice.push(...fromFindings(reqs, findings));
  advice.sort((a, b) => b.ms - a.ms || b.kb - a.kb);
  return { origins: originStats(byOrigin), advice };
}

/** Advice for what the request findings already detected, so the detection lives in one place. */
function fromFindings(reqs: readonly NetReq[], findings: NetworkFindings): NetworkAdvice[] {
  const out: NetworkAdvice[] = [];
  for (const [origin, qs] of groupBy(findings.connectionQueued ?? [], (q) => q.origin)) {
    const worst = [...qs].sort((a, b) => b.queueMs - a.queueMs);
    out.push({
      kind: "http2",
      origin,
      requestCount: qs.length,
      ms: round(qs.reduce((s, q) => s + q.queueMs, 0)),
      kb: 0,
      urls: worst.slice(0, T.urlsPerAdvice).map((q) => q.url),
    });
  }
  const lcp = findings.lcpLowPriority;
  const lcpOrigin = lcp ? originOf(lcp.url) : null;
  if (lcp && lcpOrigin) {
    const r = reqs.find((q) => q.url === lcp.url);
    out.push({
      kind: "lcp-priority",
      origin: lcpOrigin,
      requestCount: 1,
      ms: 0,
      kb: round((r?.encoded ?? 0) / 1024),
      urls: [lcp.url],
    });
  }
  return out;
}

function make(
  kind: NetworkAdviceKind,
  origin: string,
  fs: readonly Fetched[],
  cost: (f: Fetched) => number,
): NetworkAdvice {
  const worst = [...fs].sort((a, b) => cost(b) - cost(a) || (b.r.encoded ?? 0) - (a.r.encoded ?? 0));
  return {
    kind,
    origin,
    requestCount: fs.length,
    ms: round(fs.reduce((s, f) => s + cost(f), 0)),
    kb: round(fs.reduce((s, f) => s + (f.r.encoded ?? 0), 0) / 1024),
    urls: worst.slice(0, T.urlsPerAdvice).map((f) => f.r.url),
  };
}

/** No lifetime, a short one, or one that sends every visit to the server. */
function weakCachePolicy(r: NetReq): boolean {
  const cc = r.cacheControl;
  if (cc === undefined) return !r.cacheExpires;
  if (/\bno-store\b|\bno-cache\b/.test(cc)) return true;
  const maxAge = /\bmax-age=(\d+)/.exec(cc);
  if (maxAge) return Number(maxAge[1]) < T.minCacheMaxAgeS;
  return !r.cacheExpires;
}

function setupOf(f: Fetched): number {
  const p = f.phases;
  return p ? (p.dnsMs ?? 0) + (p.connectMs ?? 0) + (p.tlsMs ?? 0) : 0;
}

function durationOf(r: NetReq): number {
  return r.endEpochMs !== undefined ? r.endEpochMs - r.startEpochMs : 0;
}

function originStats(byOrigin: Map<string, Fetched[]>): OriginStat[] {
  return [...byOrigin]
    .map(([origin, fs]): OriginStat => {
      const waits = fs
        .map((f) => f.phases?.waitMs)
        .filter((w): w is number => w !== undefined)
        .sort((a, b) => a - b);
      return {
        origin,
        requestCount: fs.length,
        protocols: [...new Set(fs.map((f) => f.r.protocol).filter((p): p is string => !!p))],
        connections: new Set(fs.map((f) => f.r.connectionId).filter((c) => c !== undefined)).size,
        setupMs: round(fs.filter((f) => !f.r.connectionReused).reduce((s, f) => s + setupOf(f), 0)),
        ...(waits.length > 0 ? { medianWaitMs: round(waits[Math.floor((waits.length - 1) / 2)]!) } : {}),
        encodedKB: round(fs.reduce((s, f) => s + (f.r.encoded ?? 0), 0) / 1024),
      };
    })
    .sort((a, b) => b.requestCount - a.requestCount)
    .slice(0, T.origins);
}

function originOf(url: string): string | null {
  try {
    const o = new URL(url).origin;
    return o === "null" ? null : o;
  } catch {
    return null;
  }
}

function groupBy<T>(xs: readonly T[], keyOf: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = keyOf(x);
    const list = m.get(k);
    if (list) list.push(x);
    else m.set(k, [x]);
  }
  return m;
}
