// Per-request detail from CDP Network events: Response.timing phases,
// priority, protocol, Server-Timing. Pure: reads NetReq records produced by
// the capture layer (capture.NetworkRecorder).

import type { NetReq } from "./network";
import { round } from "./util";

/** One `Server-Timing` metric (name, optional `dur` in ms, optional `desc`). */
export interface ServerTimingEntry {
  name: string;
  durationMs?: number;
  description?: string;
}

/** Entries kept per response: a header is attacker-sized, a report is not. */
const SERVER_TIMING_MAX = 16;
/** Longest metric name kept, and where a desc is cut: for the same reason. */
const SERVER_TIMING_TEXT_MAX = 200;
/** RFC 9110 token: what a metric name may be. */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Parse `Server-Timing` from CDP response headers. The header is looked up
 * case-insensitively; CDP joins repeated headers with `\n`, so the value is
 * split on `\n` and then on `,` (outside a quoted `desc`). An entry whose name
 * is not a token is dropped, so a malformed header yields no entries rather
 * than an error.
 */
export function parseServerTiming(headers: Record<string, unknown> | undefined): ServerTimingEntry[] {
  if (!headers) return [];
  const out: ServerTimingEntry[] = [];
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== "server-timing" || typeof v !== "string") continue;
    for (const line of v.split("\n")) {
      for (const item of splitUnquoted(line, ",")) {
        const e = parseEntry(item);
        if (!e) continue;
        out.push(e);
        if (out.length === SERVER_TIMING_MAX) return out;
      }
    }
  }
  return out;
}

/** Split on `sep` outside `"…"` runs (a `\"` inside one does not end it). */
function splitUnquoted(s: string, sep: string): string[] {
  const out: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted && c === "\\") i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && c === sep) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

const DECIMAL = /^-?(\d+(\.\d+)?|\.\d+)([eE][-+]?\d+)?$/;
/** C0 / C1 controls, line / paragraph separators, and bidi overrides / isolates. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

function parseEntry(item: string): ServerTimingEntry | undefined {
  const [rawName = "", ...params] = splitUnquoted(item, ";");
  const name = rawName.trim();
  if (!TOKEN.test(name) || name.length > SERVER_TIMING_TEXT_MAX) return undefined;
  const e: ServerTimingEntry = { name };
  for (const p of params) {
    const eq = p.indexOf("=");
    if (eq < 0) continue;
    const key = p.slice(0, eq).trim().toLowerCase();
    let val = p.slice(eq + 1).trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1).replace(/\\(.)/g, "$1");
    if (key === "dur" && e.durationMs === undefined) {
      // a decimal number, as the spec's floating-point parse reads it (no hex)
      if (DECIMAL.test(val)) {
        const n = Number(val);
        if (Number.isFinite(n)) e.durationMs = n;
      }
    } else if (key === "desc" && e.description === undefined) {
      // server-controlled text the summary prints: nothing that moves or reorders the line
      const desc = val.replace(CONTROL_CHARS, "");
      e.description = desc.length > SERVER_TIMING_TEXT_MAX ? `${capText(desc)}…` : desc;
    }
  }
  return e;
}

/** The `Network.ResourceTiming` fields read here (CDP; -1 = not applicable). */
export interface CdpResourceTiming {
  /** monotonic seconds; every other field is ms relative to it */
  requestTime: number;
  dnsStart?: number;
  dnsEnd?: number;
  connectStart?: number;
  connectEnd?: number;
  sslStart?: number;
  sslEnd?: number;
  sendStart?: number;
  sendEnd?: number;
  receiveHeadersStart?: number;
  receiveHeadersEnd?: number;
}

/**
 * Where a request's time went (ms). A phase that did not happen is absent,
 * never 0: CDP's -1, DNS / connect / TLS on a reused connection, and
 * DNS / connect / TLS / send / server wait on a cache hit.
 */
export interface RequestPhases {
  /**
   * request start until DNS / connect / send began (queueing, stalled, and any
   * proxy resolution); on a service-worker response it may also include worker
   * startup and fetch-event dispatch
   */
  queueMs?: number;
  dnsMs?: number;
  /**
   * TCP connect, TLS excluded. When TLS starts with the connection (as
   * reported for QUIC / h3) there is no separate connect phase: this is
   * absent and `tlsMs` holds the whole handshake.
   */
  connectMs?: number;
  /** TLS handshake; the whole handshake when TLS starts with the connection (QUIC / h3) */
  tlsMs?: number;
  sendMs?: number;
  /** request sent until the first response header byte (server time + RTT) */
  waitMs?: number;
  /** response headers received until loadingFinished */
  downloadMs?: number;
}

export interface RequestPriority {
  /** the chain's first hop `request.initialPriority` */
  initial: string;
  /** the latest: the last hop's initialPriority, then `resourceChangedPriority` */
  final: string;
}

/** What `buildSpanNetwork` adds to a request's detail entry; each key absent without data. */
export interface RequestDetail {
  timing?: RequestPhases;
  /** CDP Response.protocol: "http/1.1", "h2", "h3", ... */
  protocol?: string;
  priority?: RequestPriority;
  /** a 103 Early Hints response arrived for the request */
  earlyHints?: true;
  serverTiming?: ServerTimingEntry[];
}

const ok = (n: number | undefined): n is number => n != null && n >= 0;

/** ms from the request's start to the base of its CDP timing (`requestTime`). */
const timingBaseMs = (r: NetReq, t: CdpResourceTiming): number => (t.requestTime - r.startMono) * 1000;

/** ms from the request's start until it left the queue (got a connection). */
/** The first SERVER_TIMING_TEXT_MAX UTF-16 units, one fewer when the cut would split a surrogate pair. */
function capText(s: string): string {
  const high = /[\uD800-\uDBFF]/.test(s[SERVER_TIMING_TEXT_MAX - 1] ?? "");
  return s.slice(0, high ? SERVER_TIMING_TEXT_MAX - 1 : SERVER_TIMING_TEXT_MAX);
}

function queueEndOffsetMs(r: NetReq): number | undefined {
  const t = r.timing;
  if (!t) return undefined;
  // proxy resolution is not a phase of its own: it and any wait after it are queue
  const firstNet = [t.dnsStart, t.connectStart, t.sendStart].find(ok);
  if (firstNet == null) return undefined;
  return Math.max(0, timingBaseMs(r, t) + firstNet);
}

/** When the request sat in the queue (epoch ms), from its CDP timing; undefined without one. */
export function queuedInterval(r: NetReq): [number, number] | undefined {
  const q = queueEndOffsetMs(r);
  return q == null ? undefined : [r.startEpochMs, r.startEpochMs + q];
}

export function requestPhases(r: NetReq): RequestPhases | undefined {
  const t = r.timing;
  if (!t) return undefined;
  const out: RequestPhases = {};
  const queue = queueEndOffsetMs(r);
  if (queue != null) out.queueMs = round(queue);
  const cache = r.fromCache === true;
  const fresh = !cache && !r.connectionReused;
  if (fresh && ok(t.dnsStart) && ok(t.dnsEnd)) out.dnsMs = round(t.dnsEnd - t.dnsStart);
  const tlsWithConnect = ok(t.sslStart) && t.sslStart === t.connectStart;
  if (fresh && ok(t.connectStart) && ok(t.connectEnd) && !tlsWithConnect)
    out.connectMs = round((ok(t.sslStart) ? t.sslStart : t.connectEnd) - t.connectStart);
  if (fresh && ok(t.sslStart) && ok(t.sslEnd)) out.tlsMs = round(t.sslEnd - t.sslStart);
  if (!cache && ok(t.sendStart) && ok(t.sendEnd)) out.sendMs = round(t.sendEnd - t.sendStart);
  const headers = ok(t.receiveHeadersStart) ? t.receiveHeadersStart : t.receiveHeadersEnd;
  if (!cache && ok(t.sendEnd) && ok(headers)) out.waitMs = round(headers - t.sendEnd);
  if (r.endEpochMs != null && ok(t.receiveHeadersEnd)) {
    const headersEnd = r.startEpochMs + timingBaseMs(r, t) + t.receiveHeadersEnd;
    out.downloadMs = round(Math.max(0, r.endEpochMs - headersEnd));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const PRIORITY_RANK: Readonly<Record<string, number>> = { VeryLow: 0, Low: 1, Medium: 2, High: 3, VeryHigh: 4 };

/** The order of a known CDP ResourcePriority (VeryLow = 0 … VeryHigh = 4); undefined otherwise. */
export function priorityRank(priority: string | undefined): number | undefined {
  return priority == null ? undefined : PRIORITY_RANK[priority];
}

/** true for a known CDP ResourcePriority below High (VeryLow / Low / Medium). */
export function isBelowHigh(priority: string | undefined): boolean {
  const rank = priorityRank(priority);
  return rank != null && rank < PRIORITY_RANK.High!;
}

/** The request's latest priority: the last hop's initialPriority, then any `resourceChangedPriority`. */
export function finalPriority(r: NetReq): string | undefined {
  return r.priority ?? r.initialPriority;
}

export function requestDetail(r: NetReq): RequestDetail {
  const timing = requestPhases(r);
  return {
    ...(timing ? { timing } : {}),
    ...(r.protocol ? { protocol: r.protocol } : {}),
    ...(r.initialPriority ? { priority: { initial: r.initialPriority, final: finalPriority(r) ?? r.initialPriority } } : {}),
    ...(r.earlyHints ? { earlyHints: true as const } : {}),
    ...(r.serverTiming && r.serverTiming.length > 0 ? { serverTiming: r.serverTiming } : {}),
  };
}
