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
  /** PerformanceNavigationTiming.name: the URL navigated to, which history.replaceState does not change */
  navigationUrl?: string;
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

const NAVIGATION_TYPES = new Set(["navigate", "reload", "back_forward", "prerender"]);

/**
 * Whether a main-frame Document request can have committed a document. A
 * failed attempt did not, and a 204 / 205 leaves the current document in place.
 */
const mayCommit = (r: NetReq) => r.failedEpochMs === undefined && r.status !== 204 && r.status !== 205;

/**
 * One navigation per document (undefined when nothing is known about it).
 * Documents are joined to the main frame's Document requests in order: each
 * takes the first unused request after the previous match that may have
 * committed a document, was sent before the following document started, and
 * whose URL (last or first hop) is the one the document was navigated to. With
 * no such request the breakdown is left out rather than guessed: the request of
 * a document loaded before capture is not in the list. A prerender activation
 * takes none.
 */
export function buildNavigations(
  docs: readonly NavigationDocument[],
  reqs: readonly NetReq[],
): Array<NavigationReport | undefined> {
  const navReqs = reqs.filter((r) => r.mainFrame && r.type === "Document" && mayCommit(r));
  let next = 0;
  return docs.map((d, i) => {
    const prerendered = d.activationStart !== undefined;
    let req: NetReq | undefined;
    if (!prerendered) {
      const before = docs[i + 1]?.timeOrigin ?? Infinity;
      const url = withoutHash(d.navigationUrl ?? d.url);
      const at = navReqs.findIndex(
        (r, j) => j >= next && r.startEpochMs < before && (withoutHash(r.url) === url || (r.firstUrl !== undefined && withoutHash(r.firstUrl) === url)),
      );
      if (at >= 0) {
        req = navReqs[at];
        next = at + 1;
      }
    }
    const nav: NavigationReport = {
      // the page can replace performance.getEntriesByType: only the defined types are printed
      ...(d.navigationType && NAVIGATION_TYPES.has(d.navigationType) ? { type: d.navigationType } : {}),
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
