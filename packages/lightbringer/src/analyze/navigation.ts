import type { BfcacheReason, NetReq } from "./network";
import { requestPhases } from "./request-detail";
import { round } from "./util";

/** A document as the collector reported it, with its Navigation Timing entry. */
export interface NavigationDocument {
  url: string;
  /** performance.timeOrigin (epoch ms) */
  timeOrigin: number;
  /** PerformanceNavigationTiming.type: navigate, reload, back_forward or prerender */
  navigationType?: string;
  /** ms from timeOrigin; only when the page was prerendered and then activated */
  activationStart?: number;
}

/**
 * How a document was navigated to and where its time before the first byte
 * went. Every field is absent when not known; none is 0 for "did not happen".
 */
export interface NavigationReport {
  /** PerformanceNavigationTiming.type */
  type?: string;
  /** ms from timeOrigin when a prerendered page was activated; its request ran on a target lightbringer does not attach to, so no breakdown follows */
  activationStart?: number;
  /** redirects before the final request (an HSTS upgrade is not one) */
  redirectCount?: number;
  /** first hop start to last hop start */
  redirectMs?: number;
  queueMs?: number;
  dnsMs?: number;
  connectMs?: number;
  tlsMs?: number;
  /** server wait: request sent until the first response byte */
  waitMs?: number;
  /**
   * why a back/forward navigation was not restored from the bfcache;
   * "disabled" when the only reason is the browser's
   * --disable-back-forward-cache (Playwright's default launch)
   */
  bfcache?: "disabled" | BfcacheReason[];
}

const DISABLED_BY_COMMAND_LINE = "BackForwardCacheDisabledByCommandLine";

const withoutHash = (url: string) => {
  const i = url.indexOf("#");
  return i < 0 ? url : url.slice(0, i);
};

/**
 * One navigation per document (undefined when nothing is known about it).
 * Documents are joined to the main frame's Document requests in order: each
 * takes the first unused request after the previous match whose URL (last or
 * first hop) is the document's, else, when the document's URL moved after load
 * (history.replaceState), the next unused request sent before the following
 * document started. A prerender activation takes none.
 */
export function buildNavigations(
  docs: readonly NavigationDocument[],
  reqs: readonly NetReq[],
): Array<NavigationReport | undefined> {
  const navReqs = reqs.filter((r) => r.mainFrame && r.type === "Document");
  let next = 0;
  return docs.map((d, i) => {
    const prerendered = d.activationStart !== undefined;
    let req: NetReq | undefined;
    if (!prerendered) {
      const before = docs[i + 1]?.timeOrigin ?? Infinity;
      const url = withoutHash(d.url);
      let at = navReqs.findIndex(
        (r, j) => j >= next && r.startEpochMs < before && (withoutHash(r.url) === url || (r.firstUrl !== undefined && withoutHash(r.firstUrl) === url)),
      );
      if (at < 0) at = navReqs.findIndex((r, j) => j >= next && r.startEpochMs < before);
      if (at >= 0) {
        req = navReqs[at];
        next = at + 1;
      }
    }
    const nav: NavigationReport = {
      ...(d.navigationType ? { type: d.navigationType } : {}),
      ...(prerendered ? { activationStart: d.activationStart } : {}),
      ...(req ? breakdown(req) : {}),
    };
    return Object.keys(nav).length > 0 ? nav : undefined;
  });
}

function breakdown(r: NetReq): NavigationReport {
  const ph = requestPhases(r) ?? {};
  const bfcache = r.bfcacheNotUsed?.length
    ? r.bfcacheNotUsed.every((e) => e.reason === DISABLED_BY_COMMAND_LINE)
      ? ("disabled" as const)
      : r.bfcacheNotUsed
    : undefined;
  return {
    ...(r.redirectCount !== undefined ? { redirectCount: r.redirectCount } : {}),
    ...(r.redirectMs !== undefined ? { redirectMs: round(r.redirectMs) } : {}),
    ...(ph.queueMs !== undefined ? { queueMs: ph.queueMs } : {}),
    ...(ph.dnsMs !== undefined ? { dnsMs: ph.dnsMs } : {}),
    ...(ph.connectMs !== undefined ? { connectMs: ph.connectMs } : {}),
    ...(ph.tlsMs !== undefined ? { tlsMs: ph.tlsMs } : {}),
    ...(ph.waitMs !== undefined ? { waitMs: ph.waitMs } : {}),
    ...(bfcache ? { bfcache } : {}),
  };
}
