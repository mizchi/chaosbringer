/**
 * `analyzeScan`: the triage step of `chaosbringer scan`. Pure — it reads the
 * reports the scan's crawls wrote and returns findings, so every rule is
 * unit-testable on a hand-built report without a browser.
 *
 * Two inputs:
 * - `baseline`: a crawl of the site as it is, with `perf` on. Bugs (errors,
 *   broken pages) and slow spots (vitals, main-thread blocking, layout work,
 *   heavy pages, leaks) are read off it.
 * - `chaos` (optional): one crawl per fault kind (500, abort, hang), the same
 *   crawl with every request to the site's API failing that way. What
 *   breaks only there (an exception, a rejection, a page that no longer
 *   loads, a step that waits out a hung request, a retry storm) is a
 *   resilience finding: the app has no path for that failure.
 *
 * Findings are signals, not verdicts: an unknown site has no fixed variant
 * to compare against, so the perf rules are thresholds (Web Vitals' own
 * good / poor bounds where one exists). Each perf finding names the entries
 * of the perf-patterns catalog that produce the same signal, as a starting
 * point for what the cause may be.
 */

import { isLoadKey } from "../perf-key.js";
import { reportSpans } from "../perf-summary.js";
import type { CrawlReport, OffsiteNavigation, PageResult, PerfSpanReport } from "../types.js";
import { describeOffsiteNavigation, offsiteRedirects } from "../offsite-navigation.js";
import type { ErrorCluster } from "../clusters.js";
import { unreachableTarget, unreachableTargetMessage } from "../unreachable-target.js";
import { CRAWLER_NAVIGATION_ERROR, stripAnsi } from "../error-text.js";
import { registrableDomain } from "lightbringer/analyze";
import type { NetworkAdvice, NetworkAdviceKind } from "lightbringer/core";
import { PERF_PAGE_LIST_CAP } from "../perf-trim.js";
import { escapeRegExp } from "../filters.js";
import { endpointLabel, isOwnApiRequest } from "./endpoints.js";
import { SERVED_NOTE } from "./blocked-responses.js";
import { mergeRunWarnings, type RunWarning } from "../run-warnings.js";

export type ScanSeverity = "high" | "medium" | "low";
export type ScanCategory = "bug" | "security" | "resilience" | "perf" | "a11y";

export interface ScanFinding {
  /** The rule that raised it, e.g. `js-exception`, `span-blocking`. Stable across runs. */
  rule: string;
  severity: ScanSeverity;
  category: ScanCategory;
  title: string;
  /**
   * Where it was seen, worst first: page URLs, or perfKeys for a step
   * (`<urlPattern> :: <kind>`), or files, capped at `SCAN_WHERE_CAP`.
   * `places` counts all of them.
   */
  where: string[];
  /**
   * How many distinct places it was seen at: `where` before the cap.
   * `analyzeScan` always sets it; optional for a finding built elsewhere or
   * read from an older `scan-report.json`, which the formatters count by
   * `where` instead.
   */
  places?: number;
  /**
   * How often it was seen: the errors for an error finding (four throws on
   * one page are 4, in 1 place), else the places.
   */
  occurrences: number;
  /** The measured facts, one short line each. */
  evidence: string[];
  /**
   * How many items `evidence` leaves out: it lists the first `SCAN_WHERE_CAP`
   * of a finding's pages, steps or files. Absent when it leaves none out. Not
   * `occurrences` less the lines: an error finding's `occurrences` counts
   * errors, and its first line sums them up. Not `places` less the cap
   * either: an error finding's evidence lists the files a failed load is
   * about (`resource: <url>`), not its pages.
   */
  unlisted?: number;
  /** What usually causes it and where to look. */
  hint: string;
  /** perf-patterns catalog entries that show this signal (`examples/perf-patterns/src/patterns/<name>.ts`). */
  patterns?: string[];
}

export interface ScanAnalysis {
  findings: ScanFinding[];
  counts: Record<ScanSeverity, number>;
  /** Failures caused by the scan's environment, left out of `findings` (see `ENVIRONMENT_CAUSES`). */
  environment: ScanEnvironmentNote[];
  /**
   * Why the findings may not cover the site: the clean crawl barely reached
   * it (one page, no links, a near-empty start page it got no further than).
   * A bot check, a rate limit or an error page reads as a clean site with few
   * findings; this says so instead. Empty when the crawl looked normal.
   */
  coverageWarnings: string[];
  /**
   * The warnings of the scan's crawls (`CrawlReport.warnings`), clean and
   * chaos, identical ones folded: what made a crawl test less than it was set
   * up to, such as a `crawler.seedFromSitemap` that could not be read, or a
   * chaos crawl's fault that matched nothing. Optional for an analysis built
   * elsewhere or read from an older `scan-report.json`.
   */
  warnings?: RunWarning[];
}

/** How many locations a finding lists. */
export const SCAN_WHERE_CAP = 5;

/**
 * Every threshold the perf rules use, in one place. `warn` raises a
 * low/medium finding, `poor` a high one. The vitals bounds are Web Vitals'
 * "good" and "poor" limits.
 */
export const SCAN_THRESHOLDS = {
  vitals: {
    LCP: { warn: 2500, poor: 4000, unit: "ms" },
    INP: { warn: 200, poor: 500, unit: "ms" },
    CLS: { warn: 0.1, poor: 0.25, unit: "" },
    FCP: { warn: 1800, poor: 3000, unit: "ms" },
    TTFB: { warn: 800, poor: 1800, unit: "ms" },
  },
  /** Long-task time inside one step (ms). */
  blockingMs: { warn: 50, poor: 200 },
  /** Slowest interaction inside one step, input → next paint (ms). */
  interactionMs: { warn: 200, poor: 500 },
  /** Forced layouts inside one step. */
  layoutCount: { warn: 30, poor: 100 },
  /** Layout time inside one step (ms); one frame is 16.7. */
  layoutMs: { warn: 16, poor: 100 },
  /** Style recalculation time inside one step (ms). */
  recalcStyleMs: { warn: 16, poor: 100 },
  /** JS execution time inside one step (ms). */
  scriptMs: { warn: 50, poor: 300 },
  /** Live DOM nodes at the end of a step. */
  domNodes: { warn: 1500, poor: 3000 },
  /** Live event listeners at the end of a step. */
  listeners: { warn: 500, poor: 2000 },
  /** JS heap growth inside one step (MB). */
  heapDeltaMB: { warn: 10, poor: 50 },
  /** Requests one action (not a page load) started. */
  actionRequests: { warn: 15, poor: 40 },
  /** How long until an action's own work finished, `max(durationMs, network.settledMs)` (ms). */
  actionEffectiveMs: { warn: 500, poor: 2000 },
  /** Requests to one endpoint (ids folded) with distinct URLs inside one step. */
  perItemRequests: { warn: 5, poor: 20 },
  /** The same API URL requested, with a response transferred, inside one step. */
  duplicateRequests: { warn: 2, poor: 5 },
  /** A single response's transfer size (KB). */
  resourceKB: { warn: 500, poor: 2000 },
  /** Page loads that downloaded the same static file again (not from cache). */
  repeatDownloads: { warn: 3, poor: 10 },
  /** Waterfall depth (serial request waves) of a page load. */
  loadWaves: { warn: 4, poor: 6 },
  /** What the best change to a step's request chain would save (ms; lightbringer's waterfall advice). */
  chainSavingMs: { warn: 100, poor: 300 },
  /** Transfer size of one page visit (KB). */
  pageKB: { warn: 1500, poor: 4000 },
  /** Third-party requests of one page visit. */
  thirdPartyRequests: { warn: 30, poor: 80 },
  /** Third-party transfer size of one page visit (KB). */
  thirdPartyKB: { warn: 500, poor: 2000 },
  /** Render-blocking stylesheets in <head> worth a finding (one or two is normal; any blocking script is flagged). */
  blockingStylesheets: 3,
  /** Dropped display frames inside one step. */
  droppedFrames: { warn: 10, poor: 30 },
  /** A single request's duration (ms). */
  slowRequestMs: { warn: 1000, poor: 3000 },
  /** Share of shipped JS the whole crawl never ran (%). */
  unusedJsPct: { warn: 50, poor: 75 },
  /** Shipped JS (KB) under which unused code is not worth a finding. */
  unusedJsMinKB: 100,
  /**
   * A step under the scan's hang fault that took at least this share of the
   * hang's release time waited the hang out: no client-side timeout.
   */
  hangWaitShare: 0.8,
  /**
   * ...unless the same step was already that slow in the clean crawl: only
   * a step whose clean effective time is under this share of the release
   * time counts.
   */
  hangCleanShare: 0.5,
  /**
   * A step under a fault that started at least this many times the requests
   * it starts clean (and at least `stormMinExtra` more) is retrying without
   * a bound.
   */
  stormRatio: 3,
  stormMinExtra: 10,
  /**
   * The network advice rules' `poor` bound, on the origin's measured cost:
   * ms for the time ones, KB for `weak-cache-policy` and
   * `uncompressed-response`. A rule with no bound here (`lcp-low-priority`)
   * always has its own severity. Whether advice is raised at all is
   * lightbringer's call (`NETWORK_AUDIT_THRESHOLDS`).
   */
  networkAdvice: {
    "missing-preconnect": { poor: 1000 },
    "http1-origin": { poor: 2000 },
    "weak-cache-policy": { poor: 2000 },
    "uncompressed-response": { poor: 1000 },
    "redirect-hop": { poor: 1000 },
    "slow-server-response": { poor: 3000 },
  },
} as const;

/** The faults a scan's chaos crawls inject, one crawl each. */
export type ScanFaultKind = "status" | "abort" | "hang";
export const SCAN_FAULT_KINDS: readonly ScanFaultKind[] = ["status", "abort", "hang"];

/** Fault names the scan's chaos crawls use (they tag spans and fault stats). */
export const SCAN_FAULT_NAMES: Record<ScanFaultKind, string> = {
  status: "scan:api-500",
  abort: "scan:api-abort",
  hang: "scan:api-hang",
};

/** How findings say which fault it was. */
export const SCAN_FAULT_LABELS: Record<ScanFaultKind, string> = {
  status: "HTTP 500",
  abort: "network failure",
  hang: "no response",
};

/** One chaos crawl: every request to the site's API endpoints answered with `fault`. */
export interface ScanChaosRun {
  fault: ScanFaultKind;
  report: CrawlReport;
}

export interface AnalyzeScanOptions {
  /** `releaseAfterMs` of the hang crawl's fault; enables the no-timeout rule. */
  hangReleaseMs?: number;
  /**
   * Regex source matching the endpoints the chaos crawls failed
   * (`endpointsPattern`). The retry-storm and no-timeout rules count only
   * requests to them; without it they count every request.
   */
  endpointPattern?: string;
  /**
   * The off-site URLs a page may redirect to (an SSO provider): those
   * redirects raise no `open-redirect`. `runScan` builds it from
   * `offsiteRedirectAllow` and the `allow` of every `noOffsiteRedirect()`
   * among the crawls' invariants. Default: none is allowed.
   */
  offsiteRedirectAllowed?: (url: string) => boolean;
}

/**
 * Failures the scan itself causes, not the site. Reported once each as a
 * note, never as a finding:
 * - a proxy on the scanning machine that refused the host, could not be
 *   reached, or wants authentication;
 * - a certificate issuer the scanning machine does not trust: a TLS-
 *   intercepting proxy whose CA the browser lacks (a site whose own page has
 *   a bad certificate still fails to load, and that is still reported);
 * - the crawler's own external-navigation guard, which also stops cross-
 *   origin iframe documents;
 * - requests cancelled in flight as the crawl navigates on (`ERR_ABORTED`:
 *   beacons and prefetches; an app's own AbortController shows the same way,
 *   and is deliberate);
 * - media the scanning browser cannot decode: Playwright's Chromium ships
 *   without the H.264 / AAC codecs that Chrome has;
 * - a response the browser refused (opaque-response blocking while the
 *   crawler intercepted requests, or a `Cross-Origin-Resource-Policy` sent
 *   only to the headless browser) that serves fine when fetched
 *   (`blocked-responses.ts` relabels those errors after the crawls).
 */
export const ENVIRONMENT_CAUSES: ReadonlyArray<{ code: string; pattern: RegExp; reason: string }> = [
  netCause("net::ERR_TUNNEL_CONNECTION_FAILED", "a proxy on the scanning machine refused the host"),
  netCause("net::ERR_PROXY_CONNECTION_FAILED", "the scanning machine's proxy could not be reached"),
  netCause("net::ERR_PROXY_AUTH_UNSUPPORTED", "the scanning machine's proxy wants authentication"),
  netCause(
    "net::ERR_CERT_AUTHORITY_INVALID",
    "the scanning browser does not trust the certificate's issuer (a TLS-intercepting proxy?); check the URL in a normal browser",
  ),
  netCause("net::ERR_BLOCKED_BY_CLIENT", "the crawler's external-navigation guard (it also stops cross-origin iframe documents)"),
  netCause("net::ERR_ABORTED", "cancelled in flight, mostly by the crawl navigating on"),
  {
    code: "net::ERR_BLOCKED_BY_ORB (served fine)",
    pattern: new RegExp(escapeRegExp(`net::ERR_BLOCKED_BY_ORB ${SERVED_NOTE}`)),
    reason: "the browser's opaque-response blocking stopped a file that serves fine when fetched directly; Chromium does that now and then while a page's requests are intercepted, as the crawler's are",
  },
  {
    code: "net::ERR_BLOCKED_BY_RESPONSE.NotSameOrigin (served fine)",
    pattern: new RegExp(escapeRegExp(`net::ERR_BLOCKED_BY_RESPONSE.NotSameOrigin ${SERVED_NOTE}`)),
    reason: "the response kept other sites out (Cross-Origin-Resource-Policy) for the scanning browser only, mostly with a bot block of its HeadlessChrome user agent; fetched directly it serves fine",
  },
  {
    code: "media: no supported source",
    pattern: /The element has no supported sources|no supported source was found/i,
    reason: "Playwright's Chromium has no H.264 / AAC codecs, which Chrome has; the same media plays there",
  },
];

/** A `net::ERR_*` cause, matched by its code. */
function netCause(code: string, reason: string): { code: string; pattern: RegExp; reason: string } {
  return { code, pattern: new RegExp(`${escapeRegExp(code)}\\b`), reason };
}

export function environmentCause(message: string): (typeof ENVIRONMENT_CAUSES)[number] | undefined {
  return ENVIRONMENT_CAUSES.find((c) => c.pattern.test(message));
}

export interface ScanEnvironmentNote {
  /** The `net::ERR_*` code, or a short name for a non-network cause. */
  code: string;
  /** Why it is the scan's, not the site's. */
  reason: string;
  /** Errors carrying it (console echoes and request failures both count). */
  count: number;
  /** Hosts whose requests failed with it, up to `SCAN_WHERE_CAP`. */
  hosts: string[];
}

/**
 * Which perf-patterns catalog entries produce each rule's signal: a pattern
 * is listed under a rule when the metric its test asserts on (or a direct
 * consequence of it: long tasks from heavy script, a slow interaction from
 * a heavy click handler) is the one the rule reads. `pnpm scan-check` in
 * examples/perf-patterns measures how well these hold up on the catalog.
 */
export const RULE_PATTERNS: Record<string, readonly string[]> = {
  "vital-lcp": ["late-discovered-lcp", "lcp-lazy-hero", "font-block-foit", "late-font-discovery", "render-blocking-script", "oversized-image", "http1-queue-critical"],
  "vital-cls": ["cls-image-no-dimensions", "cls-late-content", "font-swap-cls"],
  "vital-inp": ["long-task-click", "no-yield-before-work", "sync-xhr-click", "canvas-to-dataurl-sync", "sync-storage-on-input"],
  "vital-fcp": ["css-import-chain", "render-blocking-script", "print-stylesheet-blocking", "no-early-flush", "module-import-chain", "unbundled-modules", "revalidate-every-load"],
  "vital-ttfb": ["redirect-chain", "no-early-flush"],
  "span-blocking": [
    "long-task-click",
    "canvas-to-dataurl-sync",
    "regex-backtracking",
    "sync-xhr-click",
    "worker-offload",
    "json-deep-clone-per-click",
    "quadratic-dedupe",
    "eager-heavy-bundle",
    "console-log-heavy",
    "innerhtml-append-loop",
    "intl-formatter-per-row",
    "broad-mutation-observer",
    "full-rerender-list",
    "structured-clone-transfer",
  ],
  "span-interaction": [
    "long-task-click",
    "no-yield-before-work",
    "sync-xhr-click",
    "sync-storage-on-input",
    "canvas-to-dataurl-sync",
    "innerhtml-append-loop",
    "intl-formatter-per-row",
    "broad-mutation-observer",
  ],
  "span-script": [
    "broad-mutation-observer",
    "console-log-heavy",
    "eager-heavy-bundle",
    "full-rerender-list",
    "idle-raf-loop",
    "inline-state-bloat",
    "innerhtml-append-loop",
    "intl-formatter-per-row",
    "json-deep-clone-per-click",
    "quadratic-dedupe",
    "render-hidden-tabs",
    "structured-clone-transfer",
    "sync-storage-on-input",
    "sync-storage-read-on-load",
    "worker-offload",
  ],
  "span-layout": ["layout-thrash", "layout-animation", "unthrottled-scroll"],
  "span-layout-time": ["full-rerender-list", "offscreen-render-cost", "layout-thrash", "huge-dom"],
  "span-style": ["expensive-selectors", "runtime-style-injection", "huge-dom"],
  "dom-size": ["huge-dom", "inline-svg-icons", "render-hidden-tabs", "detached-dom-leak"],
  "many-listeners": ["no-event-delegation", "listener-leak"],
  "heap-growth": ["unbounded-memo-cache", "detached-dom-leak"],
  "memory-leak": ["detached-dom-leak", "listener-leak", "unbounded-memo-cache"],
  "chatty-action": ["analytics-per-event", "input-no-debounce", "polling-spam"],
  "slow-action": ["idb-transaction-per-item", "sync-xhr-click", "over-fetching-api", "lazy-chunk-then-fetch"],
  "request-waterfall": [
    "request-waterfall",
    "css-import-chain",
    "module-import-chain",
    "waterfall-amplifies-delay",
    "late-discovered-lcp",
    "late-font-discovery",
    "unbundled-modules",
    "dependent-chain-combine",
    "script-injected-tag-chain",
    "fetch-after-bundle",
  ],
  "shortenable-chain": [
    "request-waterfall",
    "waterfall-amplifies-delay",
    "dependent-chain-combine",
    "n-plus-one",
    "css-import-chain",
    "late-font-discovery",
    "late-discovered-lcp",
    "module-import-chain",
    "unbundled-modules",
    "script-injected-tag-chain",
    "fetch-after-bundle",
    "lazy-chunk-then-fetch",
  ],
  "dropped-frames": ["layout-animation", "unthrottled-scroll", "long-task-click"],
  "slow-request": ["no-cache-headers", "over-fetching-api", "cors-preflight-per-request", "api-redirect-hop"],
  "heavy-resource": ["font-no-subset", "oversized-image", "uncompressed-bundle", "over-fetching-api", "inline-state-bloat", "eager-heavy-bundle"],
  "duplicate-request": ["duplicate-fetch", "retry-storm"],
  "per-item-requests": ["n-plus-one"],
  "repeat-download": ["no-cache-headers", "cache-busting-query", "revalidate-every-load"],
  "page-weight": [
    "base64-inlined-assets",
    "cache-busting-query",
    "no-cache-headers",
    "inline-state-bloat",
    "unused-preload",
    "oversized-image",
    "font-no-subset",
    "over-fetching-api",
    "eager-iframes",
    "third-party-bloat",
  ],
  "third-party-heavy": ["third-party-bloat", "eager-iframes", "analytics-per-event", "cors-preflight-per-request"],
  "render-blocking": ["render-blocking-script", "css-import-chain", "print-stylesheet-blocking"],
  "oversized-image": ["oversized-image", "lcp-lazy-hero"],
  "uncompressed-text": ["uncompressed-bundle"],
  "uncompressed-response": ["uncompressed-bundle"],
  "weak-cache-policy": ["no-cache-headers", "revalidate-every-load"],
  "redirect-hop": ["redirect-chain"],
  "lcp-low-priority": ["lcp-lazy-hero", "late-discovered-lcp"],
  "slow-server-response": ["no-early-flush"],
  "never-idle": ["polling-spam", "idle-raf-loop", "retry-storm"],
  "unused-js": ["eager-heavy-bundle", "unbundled-modules", "unused-preload"],
  "no-request-timeout": ["hang-no-timeout"],
  "fault-request-storm": ["retry-storm"],
};

type Located = { where: string; value: number; line: string };

const SEVERITY_ORDER: Record<ScanSeverity, number> = { high: 0, medium: 1, low: 2 };
const CATEGORY_ORDER: Record<ScanCategory, number> = { bug: 0, security: 1, resilience: 2, a11y: 3, perf: 4 };

export function analyzeScan(
  baseline: CrawlReport,
  chaos: readonly ScanChaosRun[] = [],
  options: AnalyzeScanOptions = {},
): ScanAnalysis {
  // The clean crawl alone for the notes: the chaos crawls repeat the same
  // pages, and counting them too would multiply one blocked host by four.
  const clean = splitEnvironment(baseline);
  const environment = environmentNotes(clean.environment);
  const envPages = environmentPages(clean.environment);
  baseline = clean.report;
  chaos = chaos.map((r) => ({ ...r, report: splitEnvironment(r.report).report }));
  const findings: ScanFinding[] = [
    ...pageFailures(baseline),
    ...openRedirectFindings([baseline, ...chaos.map((c) => c.report)], options.offsiteRedirectAllowed),
    ...errorFindings(baseline, envPages),
    ...perfFindings(baseline),
    ...resilienceFindings(baseline, chaos, options),
  ].map((f) => {
    const patterns = RULE_PATTERNS[f.rule];
    return patterns ? { ...f, patterns: [...patterns] } : f;
  });
  findings.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category] ||
      b.occurrences - a.occurrences ||
      a.rule.localeCompare(b.rule),
  );
  const counts: Record<ScanSeverity, number> = { high: 0, medium: 0, low: 0 };
  for (const f of findings) counts[f.severity]++;
  // `splitEnvironment` leaves the warnings as they were.
  const warnings = mergeRunWarnings([baseline.warnings, ...chaos.map((c) => c.report.warnings)]);
  return { findings, counts, environment, coverageWarnings: coverageWarnings(baseline), warnings };
}

/** Requests / KB under which a start page is suspiciously empty for a real site. */
const NEAR_EMPTY_START = { requests: 5, kb: 50 };

function coverageWarnings(report: CrawlReport): string[] {
  const out: string[] = [];
  const start = report.pages[0];
  if (!start) return ["The crawl visited no page."];
  // What the hints below guess at is what the site served, and a start page
  // that did not load served nothing: a server that is down was told it may
  // be a single-page app, a bot check or a consent wall.
  const unreachable = unreachableTarget(report);
  if (unreachable) {
    const message = unreachableTargetMessage(unreachable);
    return [message.charAt(0).toUpperCase() + message.slice(1)];
  }
  // It did load: what it served is unknown past the crash.
  if (crashed(start)) return ["The start page's renderer crashed; see the page-crash finding."];
  if (start.status === "error" || start.status === "timeout") {
    return [`The start page did not load (${start.status}), so the crawl had nothing to follow; see the page findings.`];
  }
  const net = start.perfPage?.network;
  // Links the crawl could follow: same-site, and not back to the page itself.
  const onward = start.links.filter((l) => sameOrigin(l, start.url) && pageIdentity(l) !== pageIdentity(start.url));
  if (report.pages.length <= 1 && onward.length === 0) {
    out.push(
      "The crawl reached only the start page, and it had no same-site links to follow. It may be a single-page app with no URL per view, or the site served a bot check, a rate limit or an error page, or it needs a login (--storage-state). The findings cover that one page.",
    );
  }
  // Only when the crawl got no further: a small static site's start page is
  // just as light, and a 10-page crawl of one was told it may have been
  // served a bot check. A bot check or a consent wall stops the crawl too.
  const stoppedAtStart = report.pages.length <= 1;
  if (
    stoppedAtStart &&
    net &&
    net.totalRequests <= NEAR_EMPTY_START.requests &&
    net.totalEncodedKB < NEAR_EMPTY_START.kb
  ) {
    out.push(
      `The start page was nearly empty (${net.totalRequests} requests, ${fmt(net.totalEncodedKB)} KB). If the site normally shows more, it served the crawler something else (a bot check, a consent wall); re-run later or from another network.`,
    );
  }
  return out;
}

type EnvironmentCluster = { cluster: ErrorCluster; cause: (typeof ENVIRONMENT_CAUSES)[number] };

/** The report without its environment-caused error clusters, and those clusters with their cause. */
function splitEnvironment(report: CrawlReport): { report: CrawlReport; environment: EnvironmentCluster[] } {
  const environment: EnvironmentCluster[] = [];
  const kept: ErrorCluster[] = [];
  for (const cluster of report.errorClusters ?? []) {
    const cause = environmentCause(cluster.sample.message);
    if (cause) environment.push({ cluster, cause });
    else kept.push(cluster);
  }
  if (environment.length === 0) return { report, environment };
  return { report: { ...report, errorClusters: kept }, environment };
}

/**
 * Pages on which some request failed for an environment reason. A "Failed
 * to fetch" exception on one of them may be that failure's knock-on effect;
 * the finding says so rather than being dropped, since it cannot be proved.
 */
function environmentPages(environment: readonly EnvironmentCluster[]): Set<string> {
  const pages = new Set<string>();
  for (const { cluster } of environment) {
    if (cluster.type === "network") for (const u of cluster.urls) pages.add(u);
  }
  return pages;
}

const NETWORK_EXCEPTION = /Failed to fetch|NetworkError|Load failed|network error/i;

/**
 * The host of the script an exception or rejection was thrown in, when that
 * is another registrable domain than the site's (an ad or analytics embed);
 * `undefined` for the site's own code or a stack that names no script.
 */
function thirdPartyScript(c: ErrorCluster, baseUrl: string): string | undefined {
  if (c.type !== "exception" && c.type !== "unhandled-rejection") return undefined;
  const frame = /\b(https?:\/\/[^\s)]+?):\d+:\d+/.exec(c.sample.stack ?? "")?.[1];
  if (!frame) return undefined;
  try {
    const host = new URL(frame).hostname;
    const site = new URL(baseUrl).hostname;
    return registrableDomain(host) === registrableDomain(site) ? undefined : host;
  } catch {
    return undefined;
  }
}


function environmentNotes(environment: readonly EnvironmentCluster[]): ScanEnvironmentNote[] {
  const byCode = new Map<string, { reason: string; count: number; hosts: Set<string> }>();
  for (const { cluster: c, cause } of environment) {
    const code = cause.code;
    const entry = byCode.get(code) ?? { reason: cause.reason, count: 0, hosts: new Set<string>() };
    entry.count += c.count;
    // A request failure reads "<url> - net::ERR_…"; a console echo names no URL.
    const url = /^(https?:\/\/\S+) - /.exec(c.sample.message)?.[1];
    if (url) {
      try {
        entry.hosts.add(new URL(url).host);
      } catch {
        // not a URL after all
      }
    }
    byCode.set(code, entry);
  }
  return [...byCode.entries()]
    .map(([code, e]) => ({
      code,
      reason: e.reason,
      count: e.count,
      hosts: [...e.hosts].slice(0, SCAN_WHERE_CAP),
    }))
    .sort((a, b) => b.count - a.count);
}

// ---------------------------------------------------------------- bugs

/** A page whose renderer crashed: status `error`, but it loaded, and the `page-crash` rule reports it. */
function crashed(p: PageResult): boolean {
  return p.errors.some((e) => e.type === "crash");
}

function pageFailures(report: CrawlReport): ScanFinding[] {
  const out: ScanFinding[] = [];
  const failed = report.pages.filter((p) => (p.status === "error" || p.status === "timeout") && !crashed(p));
  if (failed.length > 0) {
    out.push({
      rule: "page-load-failed",
      severity: "high",
      category: "bug",
      title: "Pages that did not load",
      ...placesOf(failed.map((p) => p.url)),
      occurrences: failed.length,
      evidence: failed.slice(0, SCAN_WHERE_CAP).map((p) => `${p.url}: ${p.status}${linkedFrom(p)}`),
      ...unlistedOf(failed.length),
      hint: "The navigation failed or timed out. A timeout on a page that renders fine in a browser is usually a request that never settles (a long poll, a stream, an analytics beacon) — check the page's network tab.",
    });
  }
  const server = report.pages.filter((p) => (p.statusCode ?? 0) >= 500);
  if (server.length > 0) {
    out.push({
      rule: "http-5xx",
      severity: "high",
      category: "bug",
      title: "Pages answered with a server error",
      ...placesOf(server.map((p) => p.url)),
      occurrences: server.length,
      evidence: server.slice(0, SCAN_WHERE_CAP).map((p) => `${p.url}: HTTP ${p.statusCode}${linkedFrom(p)}`),
      ...unlistedOf(server.length),
      hint: "The server failed on these URLs. They were reached by following the site's own links, so a user can reach them too.",
    });
  }
  const broken = report.pages.filter((p) => {
    const s = p.statusCode ?? 0;
    return s >= 400 && s < 500;
  });
  if (broken.length > 0) {
    out.push({
      rule: "broken-link",
      severity: "medium",
      category: "bug",
      title: "Links to pages that do not exist",
      ...placesOf(broken.map((p) => p.url)),
      occurrences: broken.length,
      evidence: broken.slice(0, SCAN_WHERE_CAP).map((p) => `${p.url}: HTTP ${p.statusCode}${linkedFrom(p)}`),
      ...unlistedOf(broken.length),
      hint: "Each URL was found in a link on the site. Fix or remove the link on the page it was linked from.",
    });
  }
  return out;
}

/**
 * `open-redirect`, from the off-site navigations the crawls recorded
 * (`PageResult.offsiteNavigations`): a page that sent the browser to another
 * origin on its own (a script, a meta refresh, a 3xx), passively, on what the
 * crawls happened to visit. A target taken from the page's own URL is an
 * open redirect, `high`; one written into the page (a /chat that sends users
 * to a chat service, a login that goes to an SSO) is `low`, worth a look and
 * often what the site means. A click and an iframe are not redirects, and
 * one to a URL `allowed` passes is not reported. The clean crawl and the
 * chaos crawls visit the same pages: each redirect is counted once.
 */
function openRedirectFindings(reports: readonly CrawlReport[], allowed: (url: string) => boolean = () => false): ScanFinding[] {
  const seen = new Map<string, OffsiteNavigation>();
  for (const nav of reports.flatMap((r) => offsiteRedirects(r.pages))) {
    if (allowed(nav.to)) continue;
    const key = `${nav.from} -> ${nav.to}`;
    if (!seen.has(key)) seen.set(key, nav);
  }
  const all = [...seen.values()];
  const out: ScanFinding[] = [];
  const push = (navs: OffsiteNavigation[], f: Pick<ScanFinding, "severity" | "title" | "hint">) => {
    if (navs.length === 0) return;
    out.push({
      rule: "open-redirect",
      category: "security",
      ...f,
      ...placesOf(navs.map((n) => n.from)),
      occurrences: navs.length,
      evidence: navs.slice(0, SCAN_WHERE_CAP).map(describeOffsiteNavigation),
      ...unlistedOf(navs.length),
    });
  };
  push(
    all.filter((n) => n.reflected),
    {
      severity: "high",
      title: "Open redirect: a page sends the browser to the URL in its own address",
      hint: "Whoever writes a link to the page picks the site it sends the user to, from the site's own trusted URL: a phishing page, a fake sign-in. Resolve the target against the site's origin and follow it only when the origin is unchanged or on an allowlist; otherwise go to a default page.",
    },
  );
  push(
    all.filter((n) => !n.reflected),
    {
      severity: "low",
      title: "Off-site redirect: a page sends the browser to another origin on its own",
      hint: "The target is not in the page's URL, so this is not an open redirect as crawled; often it is meant (an SSO provider, a chat invite). Check that nothing a user controls (a cookie, a stored setting, a header) chooses it.",
    },
  );
  return out;
}

function linkedFrom(p: PageResult): string {
  return p.sourceUrl ? ` (linked from ${p.sourceUrl})` : "";
}

/**
 * A cluster of the site's own errors: not `navigation`, the crawler's own
 * navigation failing (`page.goto: Timeout 30000ms exceeded`). That is no
 * error of the site's script, and the page's failed or timed-out load is
 * reported by the page rules.
 */
type SiteErrorCluster = ErrorCluster & { type: Exclude<ErrorCluster["type"], "navigation"> };

function isSiteError(c: ErrorCluster): c is SiteErrorCluster {
  if (c.type === "navigation") return false;
  // A report an older version wrote recorded the crawler's failed
  // navigation as an `exception` (`analyzeScan` reads reports already on
  // disk); `diffReports` reads an older baseline the same way.
  return !(c.type === "exception" && CRAWLER_NAVIGATION_ERROR.test(stripAnsi(c.sample.message)));
}

/** A rule per type of the site's own errors (`SiteErrorCluster`). */
const ERROR_RULES: Record<
  SiteErrorCluster["type"],
  { rule: string; severity: ScanSeverity; category: ScanCategory; title: string; hint: string }
> = {
  exception: {
    rule: "js-exception",
    severity: "high",
    category: "bug",
    title: "Uncaught exception",
    hint: "An error reached window.onerror: the code that threw stopped, and whatever it was doing (a render, a handler) did not finish.",
  },
  "unhandled-rejection": {
    rule: "unhandled-rejection",
    severity: "high",
    category: "bug",
    title: "Unhandled promise rejection",
    hint: "A promise failed and nothing caught it: the UI waiting on it usually stays in its loading state or keeps stale data.",
  },
  crash: {
    rule: "page-crash",
    severity: "high",
    category: "bug",
    title: "The page crashed",
    hint: "The renderer process died (out of memory, or a browser bug the page triggers).",
  },
  console: {
    rule: "console-error",
    severity: "medium",
    category: "bug",
    title: "console.error",
    hint: "Logged with console.error, or a resource the browser failed to load (\"Failed to load resource\" is a 4xx/5xx subresource).",
  },
  network: {
    rule: "request-failed",
    severity: "low",
    category: "bug",
    title: "Request failed",
    hint: "A request failed at the transport level: DNS, connection refused, TLS, or a CORS or mixed-content block. (Cancelled and proxy-refused requests are not counted; see the report's notes.)",
  },
  "invariant-violation": {
    rule: "invariant-violation",
    severity: "medium",
    category: "bug",
    title: "Invariant violated",
    hint: "A check the crawl ran on every page failed.",
  },
};

/**
 * The data-safety presets (`--invariants`, `invariants.dataSafety()`), by
 * the names they report under. Hostile data that ran, reached the DOM as
 * markup or polluted `Object.prototype` is a security bug, `high` like an
 * uncaught exception; garbage text or a blank page stays `medium`, as every
 * other invariant does. The category stays `bug`, and so does the rule
 * (`invariant-violation`): the title names the preset.
 */
const DATA_SAFETY_FINDINGS: Readonly<Record<string, { severity: ScanSeverity; hint: string }>> = {
  "data.xss-marker": {
    severity: "high",
    hint: "A payload in the data ran as script. Put data into the page as text (textContent, a framework's default interpolation), never into an HTML string or a template that is evaluated.",
  },
  "data.injected-markup": {
    severity: "high",
    hint: "Data reached the DOM as markup or as a javascript: URL. Put it into the page as text, and allow only http(s) URLs in links and sources.",
  },
  "data.prototype-pollution": {
    severity: "high",
    hint: "A __proto__ key in the data reached Object.prototype through a merge or a query parser. Skip __proto__ / constructor / prototype keys, or build objects with Object.create(null) or a Map.",
  },
  "data.rendered-garbage": {
    severity: "medium",
    hint: "A value was rendered without a check: undefined, NaN, [object Object] or Invalid Date on screen. Check the value where it enters and show a fallback.",
  },
  "data.not-blank": {
    severity: "medium",
    hint: "The page rendered nothing (or an error screen): usually an error caught and swallowed. Show an error state instead.",
  },
};

/** The data-safety preset a cluster of invariant violations is from, if any. */
function dataSafetyRule(c: ErrorCluster): { severity: ScanSeverity; hint: string } | undefined {
  if (c.type !== "invariant-violation") return undefined;
  const name = (c.invariantNames ?? []).find((n) => Object.hasOwn(DATA_SAFETY_FINDINGS, n));
  return name === undefined ? undefined : DATA_SAFETY_FINDINGS[name];
}

function errorFindings(report: CrawlReport, envPages: ReadonlySet<string>): ScanFinding[] {
  const out: ScanFinding[] = [];
  // Documents that answered 4xx/5xx: the browser logs each as "Failed to load
  // resource", which `pageFailures` already reports as the page's own finding.
  const failedDocs = new Set(report.pages.filter((p) => (p.statusCode ?? 0) >= 400).map((p) => p.url));
  for (const c of report.errorClusters ?? []) {
    if (!isSiteError(c)) continue;
    // `open-redirect` reports these from the navigations themselves,
    // checked or not: the violation would be the same finding twice.
    if (c.type === "invariant-violation" && c.sample.offsiteRedirect) continue;
    const r = ERROR_RULES[c.type];
    if (c.type === "console" && /Failed to load resource/i.test(c.sample.message) && c.urls.length > 0 && c.urls.every((u) => failedDocs.has(u))) {
      continue;
    }
    const isAxe = c.type === "invariant-violation" && (c.invariantNames ?? []).some((n) => n.startsWith("a11y"));
    const data = dataSafetyRule(c);
    const auth = c.type === "console" && /Failed to load resource: the server responded with a status of 40[13]\b/.test(c.sample.message);
    const thirdParty = thirdPartyScript(c, report.baseUrl);
    const knockOn =
      (c.type === "exception" || c.type === "unhandled-rejection") &&
      NETWORK_EXCEPTION.test(c.sample.message) &&
      c.urls.length > 0 &&
      c.urls.every((u) => envPages.has(u));
    // The files a "Failed to load resource" is about (the message names
    // none), less the failed documents: the page rules report those.
    const resources = (c.resourceUrls ?? []).filter((u) => !failedDocs.has(u));
    out.push({
      rule: isAxe ? "a11y-violation" : r.rule,
      // A 401 / 403 is usually an auth check answering a logged-out visitor;
      // a third-party script's error is the embed's, though the site chose it.
      severity: auth ? "low" : (data?.severity ?? (thirdParty && r.severity === "high" ? "medium" : r.severity)),
      category: isAxe ? "a11y" : r.category,
      title: `${isAxe ? "Accessibility violation" : r.title}: ${truncate(c.sample.message, 120)}`,
      ...placesOf(c.urls),
      occurrences: c.count,
      evidence: [
        `${c.count}× on ${c.urls.length} page${c.urls.length === 1 ? "" : "s"}`,
        ...(c.sample.stack ? [truncate(firstStackFrame(c.sample.stack), 160)] : []),
        ...(auth ? ["A 401 / 403 is often an auth or session check answering a logged-out visitor; check that the page does not depend on it."] : []),
        ...(thirdParty ? [`Thrown by a third-party script (${thirdParty}), not the site's own code; the site embeds it.`] : []),
        ...(knockOn
          ? ["Every page it fired on also had a request fail for a reason of the scan's own (see the notes): it may be that failure's knock-on effect. Check in a normal browser."]
          : []),
        // Last, so the report's "… and N more" follows the list it counts.
        ...resources.slice(0, SCAN_WHERE_CAP).map((u) => `resource: ${u}`),
      ],
      ...unlistedOf(resources.length),
      hint: data?.hint ?? r.hint,
    });
  }
  return out;
}

// ---------------------------------------------------------- resilience

function resilienceFindings(
  baseline: CrawlReport,
  runs: readonly ScanChaosRun[],
  options: AnalyzeScanOptions,
): ScanFinding[] {
  const out: ScanFinding[] = [];
  const known = new Set((baseline.errorClusters ?? []).map((c) => c.key));

  // Errors that only a fault produced, merged over the runs by cluster.
  const fresh = new Map<string, { c: SiteErrorCluster; count: number; urls: Set<string>; faults: ScanFaultKind[] }>();
  for (const { fault, report } of runs) {
    for (const c of report.errorClusters ?? []) {
      if (known.has(c.key)) continue;
      // An invariant's other than the data-safety presets' is left to the
      // bug findings (an axe violation of an error state is still the
      // page's). A data-safety one only under a fault is what the fault
      // made the page show: `undefined` where a field was, a blank page.
      if (c.type === "network" || (c.type === "invariant-violation" && !dataSafetyRule(c))) continue;
      // The browser's own line about a request the fault answered is in no
      // cluster: the crawl tags it with the fault (`PageError.causedByFault`)
      // and leaves it out. This used to drop every console cluster matching
      // `Failed to load resource|net::ERR_|status of 5xx`, which also hid a
      // real 500 from another endpoint that only failed under the fault.
      if (!isSiteError(c)) continue;
      const entry = fresh.get(c.key) ?? { c, count: 0, urls: new Set<string>(), faults: [] };
      entry.count += c.count;
      for (const u of c.urls) entry.urls.add(u);
      entry.faults.push(fault);
      fresh.set(c.key, entry);
    }
  }
  for (const { c, count, urls, faults } of fresh.values()) {
    const severe = c.type === "exception" || c.type === "unhandled-rejection" || c.type === "crash";
    out.push({
      rule: "fault-new-error",
      // A console.error is the app catching the failure and logging it: worth
      // a look at what the UI showed, not a crash. A data-safety violation
      // is what the UI showed.
      severity: severe ? "high" : c.type === "invariant-violation" ? "medium" : "low",
      category: "resilience",
      title: `Only when an API request fails: ${ERROR_RULES[c.type].title}: ${truncate(c.sample.message, 100)}`,
      ...placesOf([...urls]),
      occurrences: count,
      evidence: [
        `${count}× under ${faults.map((f) => SCAN_FAULT_LABELS[f]).join(", ")}; never in the clean crawl`,
        ...(c.sample.stack ? [truncate(firstStackFrame(c.sample.stack), 160)] : []),
      ],
      // Nothing threw for a data-safety one: the page caught the failure
      // and rendered what the response left behind.
      hint:
        c.type === "invariant-violation"
          ? "The code assumes the request succeeds: when it fails, the page renders what the failed response left (undefined, NaN, nothing). Check response.ok and show an error state (message + retry) instead."
          : "The code assumes the request succeeds. Check response.ok / catch the rejection, and give the UI an error state (message + retry) instead of throwing.",
    });
  }

  // Pages that loaded clean and not under a fault.
  const cleanOk = new Set(baseline.pages.filter((p) => p.status === "success").map((p) => p.url));
  const broke = new Map<string, { status: string; faults: ScanFaultKind[] }>();
  for (const { fault, report } of runs) {
    for (const p of report.pages) {
      if (!cleanOk.has(p.url) || (p.status !== "error" && p.status !== "timeout")) continue;
      // A measured load that the fault never touched failed for another
      // reason (a slow server at that moment): not this fault's doing.
      if (p.perf && !(p.perf.faults ?? []).includes(SCAN_FAULT_NAMES[fault])) continue;
      const entry = broke.get(p.url) ?? { status: p.status, faults: [] };
      entry.faults.push(fault);
      broke.set(p.url, entry);
    }
  }
  if (broke.size > 0) {
    const urls = [...broke.keys()];
    out.push({
      rule: "fault-page-broken",
      severity: "high",
      category: "resilience",
      title: "Pages that stop loading when an API request fails",
      ...placesOf(urls),
      occurrences: urls.length,
      evidence: urls
        .slice(0, SCAN_WHERE_CAP)
        .map((u) => `${u}: ${broke.get(u)!.status} under ${broke.get(u)!.faults.map((f) => SCAN_FAULT_LABELS[f]).join(", ")} (loaded in the clean crawl)`),
      ...unlistedOf(urls.length),
      hint: "The page's load depends on the request finishing. Render the shell first and fill the data in when it arrives (or fails).",
    });
  }

  // Steps that fire far more requests when their API fails: unbounded retries.
  // Only requests to the failed endpoints count: a retry goes back to the
  // endpoint that failed, whereas a fallback (a router that reloads the whole
  // page when its data request fails) fetches the page's other resources.
  const endpoint = options.endpointPattern ? new RegExp(options.endpointPattern) : null;
  const apiRequests = (s: PerfSpanReport) =>
    endpoint ? s.network.requests.filter((q) => endpoint.test(q.url)).length : s.network.requestCount;
  const cleanRequests = new Map<string, number>();
  for (const s of reportSpans(baseline)) cleanRequests.set(s.key, Math.max(cleanRequests.get(s.key) ?? 0, apiRequests(s)));
  const storms = new Map<string, Located & { fault: ScanFaultKind }>();
  for (const { fault, report } of runs) {
    for (const s of reportSpans(report)) {
      const clean = cleanRequests.get(s.key);
      // A step that did not call the endpoint when it worked is not retrying it.
      if (clean === undefined || clean === 0) continue;
      const n = apiRequests(s);
      if (n < clean * SCAN_THRESHOLDS.stormRatio || n < clean + SCAN_THRESHOLDS.stormMinExtra) continue;
      const prev = storms.get(s.key);
      if (prev && prev.value >= n) continue;
      const what = endpoint ? "requests to the failing endpoints" : "requests";
      storms.set(s.key, { where: s.key, value: n, fault, line: `${s.key}: ${n} ${what} under ${SCAN_FAULT_LABELS[fault]} (clean ${clean})` });
    }
  }
  if (storms.size > 0) {
    out.push(
      located([...storms.values()], {
        rule: "fault-request-storm",
        severity: "high",
        category: "resilience",
        title: "Steps that multiply their requests when an API call fails (retry storm)",
        hint: "A failure is retried at once and without a bound, from every caller. Retry a bounded number of times, with exponential backoff and jitter, and stop on a 4xx.",
      }),
    );
  }

  // Steps that waited for a request that never answered.
  const release = options.hangReleaseMs;
  const hang = runs.find((r) => r.fault === "hang");
  if (hang && release !== undefined && release > 0) {
    const cleanWorst = new Map<string, { effectiveMs: number; capped: boolean }>();
    for (const s of reportSpans(baseline)) {
      const prev = cleanWorst.get(s.key);
      const eff = effectiveMs(s);
      cleanWorst.set(s.key, { effectiveMs: Math.max(prev?.effectiveMs ?? 0, eff), capped: (prev?.capped ?? false) || s.capped });
    }
    // A load whose hung requests all started after the page had painted its
    // largest content was not waiting on them: prefetches and beacons a page
    // fires once it is up. The crawl's settle waits for them, the user does not.
    // LCP when the page reported one, else its first paint: Chromium reports
    // no LCP for a page whose largest paint was never finalised.
    const lcpOfLoad = new Map<PerfSpanReport, number>();
    for (const p of hang.report.pages) {
      const painted = p.perfPage?.vitals.LCP?.value ?? p.perfPage?.vitals.FCP?.value;
      if (p.perf && painted !== undefined) lcpOfLoad.set(p.perf, painted);
    }
    const background = (s: PerfSpanReport): boolean => {
      const lcp = lcpOfLoad.get(s);
      if (lcp === undefined) return false;
      const hung = s.network.requests.filter(
        (q) => (!endpoint || endpoint.test(q.url)) && (q.unfinished === true || q.durationMs >= release * SCAN_THRESHOLDS.hangWaitShare),
      );
      return hung.length > 0 && hung.every((q) => q.startOffsetMs > lcp);
    };
    const waited = new Map<string, Located>();
    for (const s of reportSpans(hang.report)) {
      if (!(s.faults ?? []).includes(SCAN_FAULT_NAMES.hang)) continue;
      if (background(s)) continue;
      const clean = cleanWorst.get(s.key);
      if (!clean || clean.capped || clean.effectiveMs >= release * SCAN_THRESHOLDS.hangCleanShare) continue;
      const eff = effectiveMs(s);
      // An action's settle gives up at its cap while the request is still
      // open; the load's waits for it (up to the navigation timeout).
      const stillWaiting = s.capped && s.network.settledUnfinished === true;
      if (eff < release * SCAN_THRESHOLDS.hangWaitShare && !stillWaiting) continue;
      const prev = waited.get(s.key);
      if (prev && prev.value >= eff) continue;
      waited.set(s.key, {
        where: s.key,
        value: eff,
        line: stillWaiting
          ? `${s.key}: still waiting on the request when the step's settle gave up (${fmt(eff)}ms; clean ${fmt(clean.effectiveMs)}ms)`
          : `${s.key}: ${fmt(eff)}ms with a request that never answered (clean ${fmt(clean.effectiveMs)}ms)`,
      });
    }
    if (waited.size > 0) {
      out.push(
        located([...waited.values()], {
          rule: "no-request-timeout",
          severity: "medium",
          category: "resilience",
          title: "Steps that wait forever on a request that never answers (no client timeout)",
          hint: `A request that never answered was failed by the scan only after ${release}ms, and the step was still waiting. Put a deadline on the request (AbortSignal.timeout) and show a fallback with a retry.`,
        }),
      );
    }
  }
  return out;
}

/** How long until a step's own work finished: `max(durationMs, network.settledMs)`. */
function effectiveMs(s: PerfSpanReport): number {
  return Math.max(s.durationMs, s.network.settledMs ?? 0);
}

// ---------------------------------------------------------------- perf

const VITAL_HINTS: Record<string, string> = {
  LCP: "The largest element painted late. Check that it is discoverable from the HTML (no lazy-loading, no CSS background, preloaded), that nothing render-blocking sits in front of it, and that the image is sized for its slot.",
  CLS: "Content moved after it was painted. Reserve space for images (width/height), late-inserted content, and web fonts (a metric-matched fallback).",
  INP: "An interaction took long to paint its result. Break up the handler's work, yield before heavy work, and keep layout reads out of the handler.",
  FCP: "Nothing painted for a long time. Look for render-blocking scripts and stylesheets in <head> and @import chains.",
  TTFB: "The server (or a redirect chain) took long to send the first byte of the document.",
};

function perfFindings(report: CrawlReport): ScanFinding[] {
  const out: ScanFinding[] = [];
  const pages = report.pages.filter((p) => p.perfPage);

  // Web Vitals, per document.
  for (const [name, t] of Object.entries(SCAN_THRESHOLDS.vitals)) {
    const hits: Located[] = [];
    for (const p of pages) {
      for (const doc of documentsOf(p)) {
        const v = doc.vitals[name]?.value;
        if (v === undefined || v < t.warn) continue;
        hits.push({ where: doc.url, value: v, line: `${doc.url}: ${name} ${fmt(v)}${t.unit}` });
      }
    }
    if (hits.length === 0) continue;
    const worst = Math.max(...hits.map((h) => h.value));
    out.push(
      located(hits, {
        rule: `vital-${name.toLowerCase()}`,
        severity: worst >= t.poor ? "high" : "low",
        category: "perf",
        title: `${name} over ${t.warn}${t.unit}${worst >= t.poor ? ` (poor: ≥ ${t.poor}${t.unit})` : ""}`,
        hint: VITAL_HINTS[name] ?? "",
      }),
    );
  }

  // Page-level resources.
  const heavy: Located[] = [];
  const thirdParty: Located[] = [];
  const blocking: Located[] = [];
  const oversized: Located[] = [];
  const uncompressed: Located[] = [];
  for (const p of pages) {
    const s = p.perfPage!;
    if (s.network.totalEncodedKB >= SCAN_THRESHOLDS.pageKB.warn) {
      heavy.push({ where: p.url, value: s.network.totalEncodedKB, line: `${p.url}: ${fmt(s.network.totalEncodedKB)} KB over ${s.network.totalRequests} requests` });
    }
    const tp = s.network.thirdParty;
    if (tp && (tp.requestCount >= SCAN_THRESHOLDS.thirdPartyRequests.warn || tp.encodedKB >= SCAN_THRESHOLDS.thirdPartyKB.warn)) {
      const t = SCAN_THRESHOLDS;
      // Graded on whichever bound it is further past, as a share of that bound.
      const value = Math.max(tp.requestCount / t.thirdPartyRequests.poor, tp.encodedKB / t.thirdPartyKB.poor);
      thirdParty.push({ where: p.url, value, line: `${p.url}: ${tp.requestCount} third-party requests, ${fmt(tp.encodedKB)} KB` });
    }
    const rb = s.renderBlocking;
    if (rb && (rb.scripts > 0 || rb.stylesheets >= SCAN_THRESHOLDS.blockingStylesheets)) {
      blocking.push({
        where: p.url,
        value: rb.scripts * 2 + rb.stylesheets,
        line: `${p.url}: ${rb.scripts} blocking script${rb.scripts === 1 ? "" : "s"}, ${rb.stylesheets} stylesheet${rb.stylesheets === 1 ? "" : "s"} (${rb.urls.join(", ")})`,
      });
    }
    if (s.media && s.media.oversizedCount > 0) {
      oversized.push({
        where: p.url,
        value: s.media.oversizedCount,
        line: `${p.url}: ${s.media.oversizedCount} image(s), e.g. ${s.media.oversized.map((m) => `${m.url} ${fmt(m.overFetch)}× its slot, ${fmt(m.kb)} KB`).join("; ")}`,
      });
    }
    if (s.media && s.media.uncompressedCount > 0) {
      uncompressed.push({
        where: p.url,
        value: s.media.uncompressedCount,
        line: `${p.url}: ${s.media.uncompressedCount} resource(s), e.g. ${s.media.uncompressed.map((m) => `${m.url} ${fmt(m.kb)} KB`).join("; ")}`,
      });
    }
  }
  if (heavy.length > 0) {
    out.push(
      located(heavy, {
        rule: "page-weight",
        severity: severityOf(heavy, SCAN_THRESHOLDS.pageKB, "medium"),
        category: "perf",
        title: `Page visits transferring over ${SCAN_THRESHOLDS.pageKB.warn} KB`,
        hint: "Check what dominates the bytes (images, fonts, bundles, inlined state) in the page's network panel.",
      }),
    );
  }
  if (thirdParty.length > 0) {
    out.push(
      located(thirdParty, {
        rule: "third-party-heavy",
        severity: severityOf(thirdParty, { poor: 1 }, "medium"),
        category: "perf",
        title: `Page visits with over ${SCAN_THRESHOLDS.thirdPartyRequests.warn} third-party requests or ${SCAN_THRESHOLDS.thirdPartyKB.warn} KB`,
        hint: "Tags, embeds and widgets compete with the page's own resources. Defer what the first view does not need, lazy-load embeds, and batch analytics.",
      }),
    );
  }
  if (blocking.length > 0) {
    out.push(
      located(blocking, {
        rule: "render-blocking",
        severity: "low",
        category: "perf",
        title: "Render-blocking scripts or stylesheets in <head>",
        hint: "A classic <script src> without async/defer, or a stylesheet, holds the first paint until it downloads. Defer scripts; inline the critical CSS.",
      }),
    );
  }
  if (oversized.length > 0) {
    out.push(
      located(oversized, {
        rule: "oversized-image",
        severity: "medium",
        category: "perf",
        title: "Images far larger than the box they are shown in",
        hint: "At least 4× the pixels the slot displays. Serve sized variants (srcset + sizes) or resize at build time.",
      }),
    );
  }
  if (uncompressed.length > 0) {
    out.push(
      located(uncompressed, {
        rule: "uncompressed-text",
        severity: "medium",
        category: "perf",
        title: "Text resources served without compression",
        hint: "Enable gzip / brotli for text types (JS, CSS, JSON, HTML, SVG) on the server or CDN.",
      }),
    );
  }

  out.push(...networkAdviceFindings(pages));

  // Per step.
  // Actions after which the page's URL was different: route changes the
  // History API made count as moving too, though they create no document.
  const moved = new Set(report.actions.filter((a) => a.urlChanged && a.perf).map((a) => a.perf!));
  out.push(...spanFindings(reportSpans(report), moved));

  // Pages that never went quiet.
  const restless: Located[] = report.pages
    .filter((p) => (p.settleCapped ?? 0) > 0)
    .map((p) => ({ where: p.url, value: p.settleCapped!, line: `${p.url}: ${p.settleCapped} step(s) hit the settle cap` }));
  if (restless.length > 0) {
    out.push(
      located(restless, {
        rule: "never-idle",
        severity: "low",
        category: "perf",
        title: "Pages that never go quiet",
        hint: "Requests or long tasks kept arriving until the settle cap: polling, a rAF loop, retry loops, or a stream. Each costs battery and CPU in the background.",
      }),
    );
  }

  // Memory that climbs across repeats of one step.
  const leaks = (report.perf?.trends ?? []).filter((t) => t.leak);
  if (leaks.length > 0) {
    out.push(
      located(
        leaks.map((t) => ({
          where: t.name,
          value: t.perStep,
          line: `${t.name}: ${t.metric} ${t.values.map(fmt).join(" → ")} over ${t.count} repeats (+${fmt(t.perStep)} per step)`,
        })),
        {
          rule: "memory-leak",
          severity: "high",
          category: "perf",
          title: "Memory that climbs every time a step repeats",
          hint: "Something is kept per repeat: removed DOM held in a cache or closure, listeners added and never removed, or an unbounded memo.",
        },
      ),
    );
  }

  // Shipped code the crawl never ran.
  const js = report.perf?.coverage?.js;
  if (js?.usedPct !== undefined && 100 - js.usedPct >= SCAN_THRESHOLDS.unusedJsPct.warn && js.totalBytes > SCAN_THRESHOLDS.unusedJsMinKB * 1024) {
    const unused = 100 - js.usedPct;
    out.push({
      rule: "unused-js",
      severity: unused >= SCAN_THRESHOLDS.unusedJsPct.poor ? "medium" : "low",
      category: "perf",
      title: `${fmt(unused)}% of the shipped JS never ran during the crawl`,
      ...placesOf(js.lowUsage.map((f) => f.url)),
      occurrences: js.lowUsage.length,
      evidence: [
        `${fmt(js.totalBytes / 1024)} KB of JS, ${fmt(js.usedBytes / 1024)} KB executed`,
        ...js.lowUsage.slice(0, SCAN_WHERE_CAP).map((f) => `${f.url}: ${fmt(f.usedPct)}% used of ${fmt(f.totalBytes / 1024)} KB`),
      ],
      ...unlistedOf(js.lowUsage.length),
      hint: "Split code the first view does not need behind import() (routes, dialogs, editors) and drop unused dependencies.",
    });
  }
  return out;
}

const ADVICE_POOR: Readonly<Record<string, { poor: number }>> = SCAN_THRESHOLDS.networkAdvice;

/** How each kind of lightbringer network advice reads as a scan finding. */
const NETWORK_ADVICE_RULES: Record<
  NetworkAdviceKind,
  {
    rule: string;
    title: string;
    hint: string;
    warnSeverity: ScanSeverity;
    /** the measured cost graded against the rule's `poor` bound */
    value: (a: NetworkAdvice) => number;
    /** what the cost is, after "N request(s), " */
    cost: (a: NetworkAdvice) => string;
  }
> = {
  preconnect: {
    rule: "missing-preconnect",
    title: "Other origins whose first connection was slow",
    hint: "DNS, TCP and TLS to the origin ran only when its first request was due. Add <link rel=\"preconnect\" href=\"<origin>\" crossorigin> for origins the first view needs (dns-prefetch for the rest), or serve the files from the page's own origin.",
    warnSeverity: "low",
    value: (a) => a.ms,
    cost: (a) => `${fmt(a.ms)}ms connection setup`,
  },
  "lcp-priority": {
    rule: "lcp-low-priority",
    title: "LCP images requested below High priority",
    hint: "The browser fetched the largest image at Low priority and raised it only after layout found it in the viewport. Add fetchpriority=\"high\" to the <img> (and no loading=\"lazy\"), or preload it with <link rel=\"preload\" as=\"image\" fetchpriority=\"high\">.",
    warnSeverity: "medium",
    value: (a) => a.kb,
    cost: (a) => `${fmt(a.kb)} KB image`,
  },
  http2: {
    rule: "http1-origin",
    title: "Origins serving many requests over HTTP/1.1",
    hint: "HTTP/1.1 sends one request per connection at a time and browsers open about six per origin, so the rest queue. Enable HTTP/2 or HTTP/3 on the server or CDN.",
    warnSeverity: "medium",
    value: (a) => a.ms,
    cost: (a) => `${fmt(a.ms)}ms queued`,
  },
  "cache-policy": {
    rule: "weak-cache-policy",
    title: "Static files without a long cache lifetime",
    hint: "Scripts, stylesheets, fonts and images sent with no Cache-Control lifetime, a short one, no-cache or no-store are fetched or revalidated on every visit. Put a content hash in the file name and send Cache-Control: public, max-age=31536000, immutable.",
    warnSeverity: "low",
    value: (a) => a.kb,
    cost: (a) => `${fmt(a.kb)} KB fetched again on a repeat visit`,
  },
  compression: {
    rule: "uncompressed-response",
    title: "Text responses sent without Content-Encoding",
    hint: "HTML, JS, CSS, JSON and SVG compress to a fraction of their size. Enable brotli or gzip for text types on the server or CDN (static files can be compressed at build time).",
    warnSeverity: "medium",
    value: (a) => a.kb,
    cost: (a) => `${fmt(a.kb)} KB uncompressed`,
  },
  redirect: {
    rule: "redirect-hop",
    title: "Requests that went through redirects",
    hint: "Each hop is a round trip before the real request starts. Link to the final URL (scheme, host, trailing slash, locale) instead of relying on the redirect.",
    warnSeverity: "low",
    value: (a) => a.ms,
    cost: (a) => `${fmt(a.ms)}ms in redirects`,
  },
  "server-wait": {
    rule: "slow-server-response",
    title: "Responses the server took long to start",
    hint: "The time from the request being sent to its first byte is the server's (or the origin behind a CDN). Cache the response at the edge, make the slow query or render faster, or flush the page's head before the slow part.",
    warnSeverity: "medium",
    value: (a) => a.ms,
    cost: (a) => `${fmt(a.ms)}ms waiting for the first byte`,
  },
};

/**
 * One finding per kind of network advice, located by origin. An origin is
 * counted once however many pages raised it: by its worst page, since every
 * page of a site loads the same shared files, with the urls of every page.
 */
function networkAdviceFindings(pages: readonly PageResult[]): ScanFinding[] {
  const byKind = new Map<NetworkAdviceKind, Map<string, { worst: NetworkAdvice; urls: Set<string> }>>();
  for (const p of pages) {
    for (const a of p.perfPage?.network.advice ?? []) {
      const rule = NETWORK_ADVICE_RULES[a.kind];
      if (!rule) continue; // a kind this version does not know
      const origins = byKind.get(a.kind) ?? byKind.set(a.kind, new Map()).get(a.kind)!;
      const seen = origins.get(a.origin);
      if (!seen) {
        origins.set(a.origin, { worst: a, urls: new Set(a.urls) });
        continue;
      }
      if (rule.value(a) > rule.value(seen.worst)) seen.worst = a;
      for (const u of a.urls) seen.urls.add(u);
    }
  }
  const out: ScanFinding[] = [];
  for (const [kind, origins] of byKind) {
    const rule = NETWORK_ADVICE_RULES[kind];
    const hits: Located[] = [...origins].map(([origin, { worst, urls }]) => {
      const listed = [...urls].slice(0, PERF_PAGE_LIST_CAP);
      const more = urls.size - listed.length;
      return {
        where: origin,
        value: rule.value(worst),
        line: `${origin}: ${worst.requestCount} request${worst.requestCount === 1 ? "" : "s"}, ${rule.cost(worst)}, e.g. ${listed.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`,
      };
    });
    out.push(
      located(hits, {
        rule: rule.rule,
        severity: ADVICE_POOR[rule.rule] ? severityOf(hits, ADVICE_POOR[rule.rule]!, rule.warnSeverity) : rule.warnSeverity,
        category: "perf",
        title: rule.title,
        hint: rule.hint,
      }),
    );
  }
  return out;
}

interface SpanRule {
  rule: string;
  title: string;
  hint: string;
  thresholds: { warn: number; poor: number };
  /** Severity when only `warn` is crossed (`poor` is always high). */
  warnSeverity: ScanSeverity;
  value: (s: PerfSpanReport, ctx: SpanContext) => number | undefined;
  line: (s: PerfSpanReport, v: number) => string;
}

interface SpanContext {
  /** The step took the user to another view (see `navigated`). */
  navigated: (s: PerfSpanReport) => boolean;
}

const SPAN_RULES: SpanRule[] = [
  {
    rule: "span-blocking",
    title: "Steps that block the main thread",
    hint: "Long tasks inside the step: the page could not respond to input while they ran. Look at what the handler or the load runs (big bundles evaluated eagerly, loops over large data, sync work) and split it, defer it, or move it to a worker.",
    thresholds: SCAN_THRESHOLDS.blockingMs,
    warnSeverity: "medium",
    value: (s) => s.cpu.blockingMs,
    line: (s, v) => `${s.key}: ${fmt(v)}ms blocking over ${s.cpu.longTaskCount} long task(s), longest ${fmt(s.cpu.maxLongTaskMs)}ms`,
  },
  {
    rule: "span-interaction",
    title: "Slow interactions (input → next paint)",
    hint: "The click or keypress took long to show its result. The breakdown says where: input delay (main thread busy before), processing (the handler), presentation (rendering after).",
    thresholds: SCAN_THRESHOLDS.interactionMs,
    warnSeverity: "medium",
    value: (s) => s.interaction?.maxDurationMs,
    line: (s, v) =>
      `${s.key}: ${fmt(v)}ms ${s.interaction!.type} (delay ${fmt(s.interaction!.inputDelayMs)} / processing ${fmt(s.interaction!.processingMs)} / presentation ${fmt(s.interaction!.presentationMs)})`,
  },
  {
    rule: "span-script",
    title: "Steps that run a lot of JavaScript",
    hint: "JS execution time inside the step. Common causes: work done per item that could be done once, rescanning the DOM, synchronous storage or cloning, or doing all the work before the first paint.",
    thresholds: SCAN_THRESHOLDS.scriptMs,
    warnSeverity: "low",
    value: (s) => s.render.scriptMs,
    line: (s, v) => `${s.key}: ${fmt(v)}ms of script`,
  },
  {
    rule: "span-layout",
    title: "Steps that force many layouts",
    hint: "Many layouts in one step is layout thrashing: code that alternates DOM writes with reads of layout (offsetHeight, getBoundingClientRect), or an animation of a layout property. Batch the reads before the writes; animate transform.",
    thresholds: SCAN_THRESHOLDS.layoutCount,
    warnSeverity: "medium",
    value: (s) => s.render.layoutCount,
    line: (s, v) => `${s.key}: ${fmt(v)} layouts, ${fmt(s.render.layoutMs)}ms`,
  },
  {
    rule: "span-layout-time",
    title: "Steps that spend long in layout",
    hint: "Layout time grows with how much of the page is laid out again: re-rendering a whole list for one change, or laying out content nobody sees yet. Update only what changed; skip offscreen work (content-visibility: auto).",
    thresholds: SCAN_THRESHOLDS.layoutMs,
    warnSeverity: "low",
    value: (s) => s.render.layoutMs,
    line: (s, v) => `${s.key}: ${fmt(v)}ms of layout over ${s.render.layoutCount} layout(s)`,
  },
  {
    rule: "span-style",
    title: "Steps with expensive style recalculation",
    hint: "Style recalc cost grows with DOM size × selectors that have to be checked. Look for a class toggled high in the tree (on <body>) with broad or :has() rules, and runtime-injected styles.",
    thresholds: SCAN_THRESHOLDS.recalcStyleMs,
    warnSeverity: "low",
    value: (s) => s.render.recalcStyleMs,
    line: (s, v) => `${s.key}: ${fmt(v)}ms recalc style over ${s.render.recalcStyleCount} recalc(s)`,
  },
  {
    rule: "dom-size",
    title: "Large DOM",
    hint: "Every node costs memory, style and layout time. Paginate or virtualise long lists, and render hidden tabs and dialogs when they open.",
    thresholds: SCAN_THRESHOLDS.domNodes,
    warnSeverity: "low",
    value: (s) => s.memory.domNodes,
    line: (s, v) => `${s.key}: ${fmt(v)} DOM nodes`,
  },
  {
    rule: "many-listeners",
    title: "Many event listeners",
    hint: "One listener per row or per item. Delegate: one listener on the container that reads event.target.closest(...).",
    thresholds: SCAN_THRESHOLDS.listeners,
    warnSeverity: "low",
    value: (s) => s.memory.jsEventListeners,
    line: (s, v) => `${s.key}: ${fmt(v)} event listeners`,
  },
  {
    rule: "heap-growth",
    title: "Steps that grow the JS heap",
    hint: "The step left that much more JS memory in use. If it keeps growing across repeats, something is retained: a cache with no bound, closures over large data, or removed DOM held in JS.",
    thresholds: SCAN_THRESHOLDS.heapDeltaMB,
    warnSeverity: "medium",
    // Not a step that moved to another view: that is the new view's heap.
    value: (s, ctx) => (ctx.navigated(s) ? undefined : s.memory.jsHeapDeltaMB),
    line: (s, v) => `${s.key}: +${fmt(v)} MB heap (${fmt(s.memory.jsHeapUsedMB)} MB in use)`,
  },
  {
    rule: "chatty-action",
    title: "Actions that fire many requests",
    hint: "One user action started many requests: per-keystroke requests without a debounce, one analytics beacon per event, or polling that started with it.",
    thresholds: SCAN_THRESHOLDS.actionRequests,
    warnSeverity: "medium",
    // A click that navigated loaded a page: its requests are that page's.
    // Requests to an endpoint the page was already polling when the step
    // began are the poll's, not the step's (`backgroundRequests`): on a page
    // that polls every 100 ms every 2 s step saw ~20 of them. A step that
    // starts a poll still counts it, as nothing was polling before it.
    value: (s, ctx) =>
      isLoad(s) || ctx.navigated(s)
        ? undefined
        : s.network.requestCount - (s.network.backgroundRequests ?? 0),
    line: (s, v) =>
      `${s.key}: ${fmt(v)} requests, ${fmt(s.network.encodedKB)} KB${
        s.network.backgroundRequests
          ? ` (plus ${fmt(s.network.backgroundRequests)} to endpoints already polling before it)`
          : ""
      }`,
  },
  {
    rule: "slow-action",
    title: "Actions that take long to finish",
    hint: "The action's own work (its requests included) ran this long after the input. Long waits with a fast server usually mean serial work: one request, transaction or await per item, where one batched call would do.",
    thresholds: SCAN_THRESHOLDS.actionEffectiveMs,
    warnSeverity: "medium",
    // Not a click that navigated (that is a page load, graded by the vitals),
    // and not a step whose settle hit its cap (that is `never-idle`).
    value: (s, ctx) => (isLoad(s) || ctx.navigated(s) || s.capped ? undefined : effectiveMs(s)),
    line: (s, v) => `${s.key}: ${fmt(v)}ms until its work finished (span ${fmt(s.durationMs)}ms)`,
  },
  {
    rule: "request-waterfall",
    title: "Page loads with deep request chains",
    hint: "Requests that are only discovered after an earlier one finishes (script → fetch → fetch, CSS @import, module imports). Each wave adds a round trip; preload, flatten imports, or fetch in parallel.",
    thresholds: SCAN_THRESHOLDS.loadWaves,
    warnSeverity: "low",
    // Without a background poll's requests (`foregroundWaves`): each poll
    // is its own wave, so a load that polls every 100 ms read 50 waves.
    value: (s) => (isLoad(s) ? (s.network.foregroundWaves ?? s.network.waves) : undefined),
    line: (s, v) =>
      `${s.key}: ${fmt(v)} serial request waves${
        s.network.foregroundWaves != null && s.network.foregroundWaves !== s.network.waves
          ? ` (${fmt(s.network.waves)} with the requests of endpoints polled around it)`
          : ""
      }`,
  },
  {
    rule: "shortenable-chain",
    title: "Request chains a change would shorten",
    hint: "lightbringer replayed the step's requests with one chain changed and they finished this much sooner. parallelize: send the awaited requests together (Promise.all). serial-chain (dependent): a later URL uses an earlier answer; walk the chain on the server (one endpoint). serial-chain without (dependent): the answers were not inspected, so check whether each request needs the one before; if not, send them together. batch: fetch the items with the list. preload: name the late-found file in the HTML (preload, modulepreload). start-with-import: start the data request beside the import().",
    thresholds: SCAN_THRESHOLDS.chainSavingMs,
    warnSeverity: "medium",
    value: (s) => topChainAdvice(s)?.estimatedMs,
    line: (s) => {
      const a = topChainAdvice(s)!;
      const n = a.urls.length;
      return `${s.key}: ${a.kind}${a.dependent ? " (dependent)" : ""} ${n} request${n === 1 ? "" : "s"}${a.site ? ` at ${a.site}` : ""}, about ${fmt(a.estimatedMs)}ms sooner`;
    },
  },
  {
    rule: "dropped-frames",
    title: "Janky steps (dropped frames)",
    hint: "The page missed display frames during the step: long tasks, layout-triggering animations, or heavy scroll handlers.",
    thresholds: SCAN_THRESHOLDS.droppedFrames,
    warnSeverity: "low",
    value: (s) => s.frames?.droppedFrames,
    line: (s, v) => `${s.key}: ${fmt(v)} dropped frames, worst ${fmt(s.frames!.longestFrameMs)}ms`,
  },
];

/** CDP resource types a browser should be able to cache across pages. */
const STATIC_TYPES = new Set(["Script", "Stylesheet", "Image", "Font", "Media"]);

function spanFindings(spans: readonly PerfSpanReport[], moved: ReadonlySet<PerfSpanReport>): ScanFinding[] {
  const out: ScanFinding[] = [];
  const ctx: SpanContext = { navigated: (s) => navigated(s) || moved.has(s) };
  // A perfKey the crawl hit several times is one place: `located` keeps its
  // worst value.
  for (const r of SPAN_RULES) {
    const hits: Located[] = [];
    for (const s of spans) {
      const v = r.value(s, ctx);
      if (v !== undefined && v >= r.thresholds.warn) hits.push({ where: s.key, value: v, line: r.line(s, v) });
    }
    pushLocated(out, hits, { rule: r.rule, category: "perf", title: r.title, hint: r.hint }, r.thresholds, r.warnSeverity);
  }

  const slow: Located[] = [];
  const heavy: Located[] = [];
  const dup: Located[] = [];
  const perItem: Located[] = [];
  // `full` counts the loads that transferred the file (≥ 1 KB), the rest were
  // revalidations: the first full download is the one a cache needs.
  const downloads = new Map<string, { loads: number; kb: number; full: number }>();
  for (const s of spans) {
    const exact = new Map<string, number>();
    const byEndpoint = new Map<string, Set<string>>();
    for (const q of s.network.requests) {
      const path = q.url.split("?")[0]!;
      if (q.durationMs >= SCAN_THRESHOLDS.slowRequestMs.warn) {
        slow.push({ where: path, value: q.durationMs, line: `${path}: ${fmt(q.durationMs)}ms (${q.type}${q.thirdParty ? ", third-party" : ""})` });
      }
      if (q.kb >= SCAN_THRESHOLDS.resourceKB.warn) {
        heavy.push({ where: path, value: q.kb, line: `${path}: ${fmt(q.kb)} KB (${q.type}${q.thirdParty ? ", third-party" : ""})` });
      }
      // The site's own API only (a third-party beacon repeating is the tag's
      // business), and only responses that were transferred: a second request
      // answered from cache costs nothing.
      if (isOwnApiRequest(q)) {
        // A poll repeats its URL by design (`polled`): that is
        // `never-idle`'s finding, not a duplicate fetch.
        if (q.kb > 0 && !q.polled) exact.set(q.url, (exact.get(q.url) ?? 0) + 1);
        const label = endpointLabel(q.url);
        if (label?.includes(":id")) byEndpoint.set(label, (byEndpoint.get(label) ?? new Set()).add(q.url));
      }
      // The site's own files: a third party's cache headers are not the site's to set.
      if (isLoad(s) && STATIC_TYPES.has(q.type) && q.kb > 0 && !q.thirdParty && !q.url.startsWith("data:")) {
        // A revalidation is a few hundred bytes of 304.
        const revalidation = q.kb < 1;
        // The file, by its URL with cache-busting parameters dropped: a query
        // that changes on every load (`?v=<Date.now()>`) still names the same
        // file, while an image service's `?url=…&w=…` names different ones.
        const id = assetIdentity(q.url);
        const d = downloads.get(id) ?? { loads: 0, kb: 0, full: 0 };
        d.loads++;
        d.kb = Math.max(d.kb, q.kb);
        if (!revalidation) d.full++;
        downloads.set(id, d);
      }
    }
    for (const [url, n] of exact) {
      if (n < SCAN_THRESHOLDS.duplicateRequests.warn) continue;
      dup.push({ where: s.key, value: n, line: `${s.key}: ${url} requested ${n}×` });
    }
    for (const [label, urls] of byEndpoint) {
      if (urls.size < SCAN_THRESHOLDS.perItemRequests.warn) continue;
      perItem.push({ where: s.key, value: urls.size, line: `${s.key}: ${urls.size} requests to ${label}` });
    }
  }
  pushLocated(
    out,
    slow,
    {
      rule: "slow-request",
      category: "perf",
      title: `Requests slower than ${SCAN_THRESHOLDS.slowRequestMs.warn}ms`,
      hint: "Slow server responses or large downloads. Check whether they are on the critical path, cacheable, or can be streamed / paginated.",
    },
    SCAN_THRESHOLDS.slowRequestMs,
    "low",
  );
  pushLocated(
    out,
    heavy,
    {
      rule: "heavy-resource",
      category: "perf",
      title: `Single responses over ${SCAN_THRESHOLDS.resourceKB.warn} KB`,
      hint: "One file or response this large: an unsubsetted font, an image at camera resolution, a bundle nobody split, or an API response with every field of every record.",
    },
    SCAN_THRESHOLDS.resourceKB,
    "medium",
  );
  pushLocated(
    out,
    dup,
    {
      rule: "duplicate-request",
      category: "perf",
      title: "The same API request made more than once in one step",
      hint: "Several components fetch the same thing, or a failed call is retried in a loop. Share one in-flight promise (a request cache), and bound retries.",
    },
    SCAN_THRESHOLDS.duplicateRequests,
    "medium",
  );
  pushLocated(
    out,
    perItem,
    {
      rule: "per-item-requests",
      category: "perf",
      title: "One request per item (N+1)",
      hint: "A request per row of a list: fetch them in one call (an ids= batch endpoint, or include the related data in the list response).",
    },
    SCAN_THRESHOLDS.perItemRequests,
    "medium",
  );
  const repeated: Located[] = [];
  let fullDownloads = false;
  for (const [path, d] of downloads) {
    if (d.loads < SCAN_THRESHOLDS.repeatDownloads.warn) continue;
    // Downloaded in full once and revalidated after (htmx.org's max-age=0,
    // must-revalidate with an ETag) is a round trip per load, not the bytes.
    if (d.full >= SCAN_THRESHOLDS.repeatDownloads.warn) {
      fullDownloads = true;
      repeated.push({ where: path, value: d.full, line: `${path}: downloaded again on ${d.full} page loads (${fmt(d.kb)} KB)` });
    } else {
      const revalidations = d.loads - d.full;
      const line =
        d.full === 0
          ? `${path}: revalidated (not reused from cache) on ${revalidations} page loads (${fmt(d.kb)} KB)`
          : `${path}: downloaded once (${fmt(d.kb)} KB), then revalidated (not reused from cache) on ${revalidations} page loads`;
      repeated.push({ where: path, value: d.loads, line });
    }
  }
  if (repeated.length > 0) {
    out.push(
      located(repeated, {
        rule: "repeat-download",
        // A revalidation costs a round trip, not the bytes: medium at most.
        severity: fullDownloads ? severityOf(repeated, SCAN_THRESHOLDS.repeatDownloads, "medium") : "medium",
        category: "perf",
        title: "Static files downloaded again on every page",
        hint: "The browser did not reuse its cached copy: no Cache-Control (or no-cache / must-revalidate on a file that never changes), or a URL that changes on every load. Fingerprint file names and serve them immutable.",
      }),
    );
  }
  return out;
}

// -------------------------------------------------------------- helpers

/** Query keys whose value changes per render to defeat the cache, not to pick a file. */
const CACHE_BUST_KEYS = new Set(["v", "ver", "version", "t", "ts", "time", "timestamp", "_", "cb", "cachebust", "cachebuster", "bust", "nocache", "rand", "r"]);

/** `url` without its fragment and its cache-busting query parameters. */
export function assetIdentity(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    // A copy, whatever the lint says: the loop deletes from the params it
    // walks, and a live URLSearchParams iterator skips the entry after each
    // one it deletes.
    // oxlint-disable-next-line unicorn/no-useless-spread
    for (const [k, v] of [...u.searchParams]) {
      if (CACHE_BUST_KEYS.has(k.toLowerCase()) || /^\d{8,}$/.test(v) || /^[0-9a-f]{16,}$/i.test(v)) u.searchParams.delete(k);
    }
    return u.toString().replace(/\?$/, "");
  } catch {
    return url;
  }
}

/** A step that created a document: a click that followed a link, a submit that reloaded. */
function navigated(s: PerfSpanReport): boolean {
  return (s.navigations ?? 0) > 0;
}

/** The waterfall advice of a step that saves the most (lightbringer sorts it so). */
function topChainAdvice(s: PerfSpanReport) {
  return s.network.waterfall?.advice[0];
}

function isLoad(s: PerfSpanReport): boolean {
  return isLoadKey(s.key);
}

function documentsOf(p: PageResult): Array<{ url: string; vitals: Record<string, { value: number }> }> {
  const s = p.perfPage!;
  // A document on another origin is another site's page: a click that went
  // there before the crawler came back.
  if (s.documents && s.documents.length > 0) return s.documents.filter((d) => sameOrigin(d.url, p.url));
  return [{ url: p.url, vitals: s.vitals }];
}

/** A URL as a page: fragment, query and trailing slash dropped. */
function pageIdentity(url: string): string {
  return url.replace(/[#?].*$/, "").replace(/\/$/, "");
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** Push a finding for `hits` when there are any: high when one reached `t.poor`, else `warnSeverity`. */
function pushLocated(
  out: ScanFinding[],
  hits: Located[],
  f: Omit<ScanFinding, "where" | "places" | "occurrences" | "evidence" | "severity">,
  t: { poor: number },
  warnSeverity: ScanSeverity,
): void {
  if (hits.length > 0) out.push(located(hits, { ...f, severity: severityOf(hits, t, warnSeverity) }));
}

function severityOf(hits: readonly Located[], t: { poor: number }, warnSeverity: ScanSeverity): ScanSeverity {
  return hits.some((h) => h.value >= t.poor) ? "high" : warnSeverity;
}

function located(
  hits: Located[],
  f: Omit<ScanFinding, "where" | "places" | "occurrences" | "evidence">,
): ScanFinding {
  const sorted = [...hits].sort((a, b) => b.value - a.value);
  // One entry per location: a document's vitals can be reported by two visits.
  const seen = new Set<string>();
  const unique = sorted.filter((h) => (seen.has(h.where) ? false : (seen.add(h.where), true)));
  return {
    ...f,
    where: unique.slice(0, SCAN_WHERE_CAP).map((h) => h.where),
    places: unique.length,
    occurrences: unique.length,
    evidence: unique.slice(0, SCAN_WHERE_CAP).map((h) => h.line),
    ...unlistedOf(unique.length),
  };
}

/** `where` and `places` for `xs`: each place once, the first `SCAN_WHERE_CAP` of them listed. */
function placesOf(xs: readonly string[]): Pick<ScanFinding, "where" | "places"> {
  const unique = [...new Set(xs)];
  return { where: unique.slice(0, SCAN_WHERE_CAP), places: unique.length };
}

/** `unlisted` for `n` items of which the evidence lists the first `SCAN_WHERE_CAP`. */
function unlistedOf(n: number): Pick<ScanFinding, "unlisted"> {
  return n > SCAN_WHERE_CAP ? { unlisted: n - SCAN_WHERE_CAP } : {};
}

function fmt(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (Math.abs(n) >= 100) return String(Math.round(n));
  if (Math.abs(n) >= 1) return String(Math.round(n * 10) / 10);
  return String(Math.round(n * 1000) / 1000);
}

function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

function firstStackFrame(stack: string): string {
  const frame = stack.split("\n").find((l) => /^\s*at\s/.test(l));
  return (frame ?? stack.split("\n")[0] ?? "").trim();
}
