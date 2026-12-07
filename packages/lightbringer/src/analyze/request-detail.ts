// Per-request detail from CDP Network events: Response.timing phases,
// priority, protocol, Server-Timing. Pure: reads NetReq records produced by
// the capture layer (capture.NetworkRecorder).

/** One `Server-Timing` metric (name, optional `dur` in ms, optional `desc`). */
export interface ServerTimingEntry {
  name: string;
  durationMs?: number;
  description?: string;
}

/** Entries kept per response: a header is attacker-sized, a report is not. */
const SERVER_TIMING_MAX = 16;
/** RFC 9110 token: what a metric name may be. */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Parse `Server-Timing` from CDP response headers. The header is looked up
 * case-insensitively; CDP joins repeated headers with `\n`, so the value is
 * split on `\n` and then on `,`. An entry whose name is not a token is
 * dropped, so a malformed header yields no entries rather than an error.
 */
export function parseServerTiming(headers: Record<string, unknown> | undefined): ServerTimingEntry[] {
  if (!headers) return [];
  const out: ServerTimingEntry[] = [];
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== "server-timing" || typeof v !== "string") continue;
    for (const line of v.split("\n")) {
      for (const item of line.split(",")) {
        const e = parseEntry(item);
        if (e && out.length < SERVER_TIMING_MAX) out.push(e);
      }
    }
  }
  return out;
}

function parseEntry(item: string): ServerTimingEntry | undefined {
  const [rawName = "", ...params] = item.split(";");
  const name = rawName.trim();
  if (!TOKEN.test(name)) return undefined;
  const e: ServerTimingEntry = { name };
  for (const p of params) {
    const eq = p.indexOf("=");
    if (eq < 0) continue;
    const key = p.slice(0, eq).trim().toLowerCase();
    let val = p.slice(eq + 1).trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    if (key === "dur" && e.durationMs === undefined) {
      const n = Number(val);
      if (val !== "" && Number.isFinite(n)) e.durationMs = n;
    } else if (key === "desc" && e.description === undefined) {
      e.description = val;
    }
  }
  return e;
}
