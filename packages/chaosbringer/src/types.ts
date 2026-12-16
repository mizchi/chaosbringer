/**
 * Core types for Chaos Crawler
 */

import type {
  BudgetMetric,
  DocumentReport,
  MemoryTrend,
  NetworkAdvice,
  PaintWaitRecord,
  SpanReport,
  VitalSample,
} from "lightbringer/core";
import type { AdvisorConfig } from "./advisor/types.js";
import type { ServerFaultEventAttrs } from "./server-fault-events.js";
import type { RunWarning } from "./run-warnings.js";

export type { AdvisorConfig } from "./advisor/types.js";

export interface CrawlerOptions {
  /** Base URL to start crawling */
  baseUrl: string;
  /** Maximum number of pages to visit */
  maxPages?: number;
  /** Maximum random actions per page */
  maxActionsPerPage?: number;
  /** Page load timeout in ms */
  timeout?: number;
  /**
   * Extra options forwarded to `chromium.launch()`. `headless` here loses to
   * the top-level `headless` option, which is the one the CLI sets.
   *
   * The case this exists for is Chromium's Private Network Access classifier:
   * a page served from a non-loopback origin cannot load a `127.0.0.1`
   * sub-resource, and switching origins does not help once the response is
   * intercepted, because Chromium does not classify an intercepted response
   * as loopback. `{ args: ["--disable-web-security"] }` is the workaround —
   * test-only, never ship it. The README documented this before the option
   * existed, so anyone who followed it was passing a field nothing read.
   */
  // NonNullable: launch()'s parameter is optional, and `Omit` over
  // `LaunchOptions | undefined` has no keys, which rejected every field.
  launchOptions?: Omit<NonNullable<Parameters<typeof import("playwright").chromium.launch>[0]>, "headless"> & {
    headless?: boolean;
  };
  cdpEndpoint?: string;
  cdpTargetId?: string;
  terminalBrowser?: boolean;
  /** Run browser in headless mode */
  headless?: boolean;
  /** Take screenshots of visited pages */
  screenshots?: boolean;
  /** Directory to save screenshots */
  screenshotDir?: string;
  /** URL patterns to exclude (regex strings) */
  excludePatterns?: string[];
  /**
   * Error message patterns to ignore (regex strings).
   *
   * Matched (case-insensitively) against `PageError.message` for **every**
   * error the page raised — `console`, `network`, `exception`,
   * `unhandled-rejection`, and `invariant-violation` — but not the crawler's
   * own `navigation` failing or a renderer `crash`: those are the page's
   * status, which a pattern cannot make a success. There is no separate
   * `ignoreNetworkErrorPatterns`; use this single allowlist for both
   * console noise and network noise.
   *
   * A `network` error's message is `"<request url> - <errorText>"`, so a
   * pattern can name either half: `"analytics"` silences a third-party
   * beacon, `"net::ERR_FAILED"` silences a class of failure wherever it
   * happens. (This path used to test the URL alone, which meant the second
   * form silenced the console copy of an aborted request and left the network
   * copy standing.)
   */
  ignoreErrorPatterns?: string[];
  /**
   * Request URL patterns (regex strings) whose 4xx / 5xx responses are not
   * HTTP errors: not in `summary.httpErrors`, not under `--fail-on-http`, and
   * the browser's "Failed to load resource: the server responded with a
   * status of …" line about the file is dropped like an `ignoreErrorPatterns`
   * match. That line names no URL, so `ignoreErrorPatterns` cannot single
   * out one endpoint (a session check's 401, a missing favicon); this does.
   * A transport failure of the same URL (`net::ERR_…`) is still recorded.
   * (The `net::ERR_ABORTED` a stylesheet or script also fails with after a
   * 4xx / 5xx is not a transport failure: it is never a `network` error.)
   */
  ignoreHttpPatterns?: string[];
  /**
   * Count the browser's echo of a fault this run injected as an ordinary
   * error, as versions before this option did. By default a console
   * "Failed to load resource" line or a `network` error about a request one
   * of the run's own fault rules answered (a `faults.status` / `abort` /
   * released `hang`, on the page or its service worker, or a server-side
   * `5xx` from `@mizchi/server-faults` in `server: { mode: "remote" }`) is
   * tagged `causedByFault` and left out of the summary counts, the error
   * clusters, `--strict`, `--fail-on-http` and `--fail-on-network`: it is
   * the fault, not something the app did. It is counted as
   * `summary.faultEchoes` and the rule's `faultInjections[].echoes`, and
   * left out of `PageResult.hasErrors`, flake's page status, the failure
   * bundles and the Playwright fixture's `expectNoErrors` /
   * `chaosExpect.toHaveNoErrors`. It stays in `page.errors`, in
   * `totalErrors` (the raw count) and in the JUnit output, whose
   * `<failure>` per error flaker reads. `true` records it untagged and
   * counts it everywhere, so a strict test of a status fault fails on it
   * again (the rule's `echoes` still counts it).
   */
  strictCountsFaultEchoes?: boolean;
  /** URL patterns to treat as SPA (regex strings) - errors from these are categorized separately */
  spaPatterns?: string[];
  /** Viewport size */
  viewport?: { width: number; height: number };
  /** Custom user agent */
  userAgent?: string;
  /**
   * Block navigation to external domains (default `true`). On its own this
   * blocks through CDP, on document requests only, so the browser HTTP cache
   * stays on; see `httpCache`.
   */
  blockExternalNavigation?: boolean;
  /**
   * The browser HTTP cache on crawled pages (default `true`: on).
   *
   * With the default, a page reuses what an earlier page of the same crawl
   * cached, as a real repeat visit would — so perf numbers after the first
   * page are warm, and a site that sends no caching headers shows up as
   * repeated downloads. `false` disables the cache on every page
   * (`Network.setCacheDisabled`), which is how every crawl ran while
   * external-navigation blocking still went through a route: use it to keep
   * comparing against perf baselines recorded cold.
   *
   * `true` cannot hold where every request must reach a route: fault
   * injection (`faultInjection`), `traceparent` and HAR replay intercept every
   * request with a Playwright route, and Playwright turns the cache off on any
   * page that has one. Pages are measured cold in those runs whatever this
   * says.
   */
  httpCache?: boolean;
  /**
   * Inject a fresh W3C `traceparent` header onto every request the browser
   * sends. Pair with an OTel-instrumented server to correlate browser-driven
   * actions with server-side traces.
   *
   * - `true` / `{}`        — generate a new trace per request.
   * - `false` / undefined  — do nothing (default).
   * - `{ onInject }`       — also receive the generated traceparent so the
   *                          consumer can stash it in their own report.
   *
   * Existing `traceparent` headers (e.g. set by another middleware) are left
   * alone so explicit propagation always wins.
   */
  traceparent?: boolean | TraceparentInjectionOptions;
  /** Action weighting configuration */
  actionWeights?: ActionWeights;
  /**
   * Also find targets through Playwright's accessibility snapshot
   * (`aria-targets.ts`): controls the CSS scrape misses (a `<div onclick>`
   * with a pointer cursor) become targets, and every target the snapshot
   * also sees is described from the tree (`button "Pay" — in dialog
   * "Checkout"`) to drivers and models. Costs a snapshot per page and per
   * driver step. Default false.
   */
  ariaTargets?: boolean;
  /**
   * Serve the browser the crawl launches to other Playwright clients while it
   * runs (`browser.bind`, Playwright 1.59+): `npx playwright cli attach
   * <title>` or `npx playwright mcp --endpoint <endpoint>` then see and act on
   * the crawl's pages. `true` binds as "chaosbringer". Ignored when attaching
   * over CDP. The endpoint is reported through `onBind` and the log.
   */
  bind?: import("./browser-bind.js").BindSpec;
  /** Log file path (enables file logging) */
  logFile?: string;
  /**
   * Log level. Default `info` with `logFile`; `warn` with `logToConsole`
   * alone.
   */
  logLevel?: "debug" | "info" | "warn" | "error";
  /**
   * Also log to the console. With `logFile`, each line goes to the console
   * by level (`console.log` / `warn` / `error`), as well as to the file.
   * Alone, every line goes to stderr, from `warn` up unless `logLevel` says
   * otherwise. The setup problems among them are in `report.warnings`
   * either way.
   */
  logToConsole?: boolean;
  /** Enable recovery from 404/dead links */
  enableRecovery?: boolean;
  /** Number of recent operations to keep for recovery dump */
  recoveryHistorySize?: number;
  /** Seed for deterministic action selection. Random if omitted. */
  seed?: number;
  /** Assertions to evaluate on each page. */
  invariants?: Invariant[];
  /** Fault injection rules applied via Playwright's route API. */
  faultInjection?: FaultRule[];
  /**
   * Page-lifecycle fault injection. Each fault fires at a specific stage of a
   * page visit and perturbs the browser side (CPU throttle, storage wipe,
   * Service Worker cache eviction, …). Distinct from `faultInjection`, which
   * acts on individual network requests.
   */
  lifecycleFaults?: LifecycleFault[];
  /**
   * JS-runtime fault injection. Each fault is a persistent monkey-patch
   * installed via `addInitScript` on every page navigation, subverting
   * in-page JS APIs (fetch / Date / performance / etc.) so the app sees
   * client-side failures that no network mock would expose. Distinct from
   * `faultInjection` (request-scoped) and `lifecycleFaults` (one-shot at
   * named stages).
   */
  runtimeFaults?: RuntimeFault[];
  /**
   * Iframe-load fault injection. Each fault monkey-patches
   * `HTMLIFrameElement.prototype.src` (and `setAttribute("src", ...)`) so
   * the fault fires the moment the host page assigns the iframe's URL.
   * Use to test host libraries that inject iframes (ad SDKs, embeddable
   * widgets, checkout flows) against slow / stuck / mid-load-removed
   * iframes — a class of failure that `faultInjection` (request-scoped)
   * can't express because the iframe element's own `onload` is observed
   * by the parent page, not by Playwright's `route()`.
   */
  iframeFaults?: IframeFault[];
  /**
   * Opt-in coverage-guided action selection. When enabled, the crawler
   * attaches a V8 precise-coverage collector (CDP `Profiler.takePreciseCoverage`)
   * to every page, attributes per-action coverage deltas to the target that
   * fired them, and biases subsequent action weighting toward targets that
   * historically delivered new coverage. Reproducibility now spans
   * `(seed, coverageFeedback)` — same seed + same feedback config → same
   * action sequence.
   */
  coverageFeedback?: CoverageFeedbackOptions;
  /**
   * Raw JavaScript to evaluate on every page before any of the page's own
   * scripts run, installed at the context level so pages opened via
   * `window.open` inherit it too.
   *
   * The fault layers use `addInitScript` for exactly this reason: to patch an
   * API the app is about to call, you have to be there before it calls it. A
   * script installed from an `afterLoad` invariant instead is already too
   * late for anything the page did while loading, and the gap does not
   * announce itself — an observer that missed the load reports zero
   * observations, which reads as "nothing happened" rather than "I wasn't
   * watching yet".
   *
   * Each string is installed verbatim, so wrap in an IIFE and guard against
   * double-install (`if (window.__myFlag) return;`) — Playwright re-runs init
   * scripts on every navigation, including same-page iframes.
   */
  initScripts?: readonly string[];
  /** HAR record/replay configuration for deterministic network state. */
  har?: HarConfig;
  /**
   * Per-metric performance budget (in ms). Keys match PerformanceMetrics;
   * omitted keys are not enforced. A breach is recorded as an invariant
   * violation, so it always fails the run.
   */
  performanceBudget?: PerformanceBudget;
  /**
   * Path to write a JSONL trace of every navigation + action performed. Used
   * as input to replay mode and to the `minimize` subcommand — the exact
   * crawl can be replayed without rerolling the RNG.
   */
  traceOut?: string;
  /**
   * Path to a trace file produced by `traceOut`. When set, the crawler
   * ignores its weighted-random driver and plays back the recorded visits
   * and actions verbatim.
   */
  traceReplay?: string;
  /**
   * URL or filesystem path to a sitemap.xml (or sitemap index). Every URL
   * listed — including URLs resolved via nested indexes — is prepended to
   * the crawl queue before discovered links, filtered to the same origin
   * as `baseUrl`. Useful for sites whose nav is JS-rendered and so missed
   * by the crawler's link extraction.
   */
  seedFromSitemap?: string;
  /**
   * Name of a Playwright device descriptor to emulate (e.g. "iPhone 14",
   * "Pixel 7", "iPad Pro 11"). Applied to the browser context — sets
   * viewport, userAgent, deviceScaleFactor, isMobile, and hasTouch.
   */
  device?: string;
  /**
   * Network throttling preset applied via CDP on every page. Supported:
   * "slow-3g" / "fast-3g" / "offline". Omit to use the default network.
   */
  network?: NetworkProfile;
  /**
   * Path to a Playwright storage state file (cookies + localStorage) to
   * preload into the browser context. Lets the crawler start a run as an
   * already-authenticated user — generate the file with
   * `await context.storageState({ path })` in a login script, then point
   * this at it. The file is not modified by the crawl.
   */
  storageState?: string;
  /**
   * 0-based index of this shard in a parallel run. Must be paired with
   * `shardCount`. The crawler hashes every discovered URL and only processes
   * those where `hash(url) % shardCount === shardIndex`. `baseUrl` is always
   * processed regardless of hash so every shard can seed its BFS.
   */
  shardIndex?: number;
  /** Total number of shards in a parallel run. Must be >= 1. */
  shardCount?: number;
  /**
   * Per-failure artifact bundling. When set, every page that errors,
   * times out, crashes, or surfaces invariant violations gets its own
   * directory under `dir` containing the screenshot, HTML, error list,
   * trace up to that point, and a `repro.sh` to replay it. Designed to
   * make a CI failure self-contained — drop the bundle into an issue
   * and the reader can reproduce locally.
   */
  failureArtifacts?: FailureArtifactsOptions;
  /**
   * Opt-in vision-language model advisor that picks the next action
   * when the coverage-guided heuristic stalls. See
   * `docs/superpowers/specs/2026-05-01-vlm-action-advisor-design.md`.
   * Default: undefined (advisor disabled, zero overhead).
   */
  advisor?: AdvisorConfig;
  /**
   * Pluggable action selector. When set, the chaos action loop delegates
   * per-step action selection to this driver instead of the built-in
   * weighted-random heuristic. Combine with `compositeDriver` /
   * `samplingDriver` / `aiDriver` to mix cheap heuristics with model
   * calls. Default: undefined (legacy weighted-random + optional advisor
   * fallback behaviour).
   *
   * The driver is opaque to the crawler at the type level — see
   * `./drivers/index.js` for concrete implementations and combinators.
   * Typed as `unknown` here to avoid a circular import; the crawler
   * does a structural check at runtime.
   */
  driver?: unknown;
  /**
   * Optional goal hint for the driver, on every `DriverStep` as `goal`.
   * `aiDriver` surfaces it in the prompt as a `Goal: ...` line, unless it
   * was built with a `goal` of its own; the other built-in drivers do not
   * read it. Example: "find form validation bugs". Default: undefined.
   */
  driverGoal?: string;
  /**
   * Per-step performance measurement, with
   * [lightbringer](../lightbringer) as the engine. Off by default. When on,
   * every page load and every chaos action becomes a measured span —
   * network, main-thread blocking, render, memory, interaction latency — on
   * `PageResult.perf` and `ActionResult.perf`. `true` is `{ level: "light" }`.
   *
   * Unset, the crawler opens no extra CDP session and records no spans; the
   * only perf work left is the always-on collector that fills
   * `PerformanceMetrics.lcp` / `.tbt`.
   */
  perf?: boolean | PerfOptions;
  /**
   * Per-span budgets, scoped by a glob over the span's `perfKey`. Checked
   * when a page finishes, against its load span and every action span; a
   * span over a limit becomes an `invariant-violation` named
   * `perf-budget.<metric>`, like a `performanceBudget` breach, so it fails
   * the run and reaches JUnit, the reporter and error clusters unchanged.
   *
   * Every rule whose `match` fits a span applies — not only the first — so a
   * broad rule (`"* :: click *"`) and a tighter one for a hot route
   * (`"/cart :: click *"`) both hold. See `PerfBudgetRule`.
   *
   * Spans only exist with `perf` on, so rules with `perf` unset turn it on at
   * light level; `perf: false` together with rules is refused, because every
   * rule would pass without measuring anything.
   */
  perfBudgets?: PerfBudgetRule[];
  /**
   * @internal Set by the CLI: the `--perf-budgets` file `perfBudgets` was read
   * from, so `reproCommand` can point back at it.
   */
  perfBudgetsFile?: string;
  /**
   * @internal Set by the CLI: the flags it acts on itself rather than through
   * these options (`--strict`, the `--axe` / `--visual-*` invariants it
   * builds, `--allow-settle-mismatch`), so `reproCommand` and each failure
   * bundle's `repro.sh` carry them too.
   */
  cliReproFlags?: ReproFlag[];
  /**
   * How the crawler waits for the page to settle after `page.goto` and after
   * each chaos action. Default `"networkidle"`: exactly the waits the crawler
   * has always made (a `networkidle` navigation, `waitForLoadState
   * ("networkidle", 2000 ms)` after a click, a fixed 100 ms between actions).
   *
   * `"adaptive"` waits until the page is quiet instead: no request of the
   * page in flight and no long task for a quiet window (100 ms), and at least
   * two animation frames since the step, capped at the old timeouts (the
   * navigation `timeout` after a load, 2000 ms after an action). A load that
   * long tasks alone keep busy, a long task in every quiet window with
   * nothing in flight, or request churn alone — requests that keep starting
   * and finishing, none open for over half that streak — stops earlier,
   * after max(5 s, ten quiet windows) of that, and counts as capped (never
   * idle). A number is
   * `"adaptive"` with that quiet window in ms — e.g. a `quiescenceMs` solved
   * from a calibrated `TimingProfile`. A settle that hits its cap sets
   * `capped` on the step's perf span and counts in `PageResult.settleCapped`.
   *
   * Opt-in, and staying that way: switching the default would change the
   * timing of existing crawls, recorded traces and calibrated profiles.
   */
  settle?: SettleMode;
  /** @internal Set by `chaos({ server })`. */
  server?: ChaosRemoteServer;
}

/**
 * Settings for `CrawlerOptions.perf`. CPU and network throttling are not
 * here on purpose: the crawler already owns them (`faults.cpu()`,
 * `network`), and a second throttle would make the two fight.
 */
export interface PerfOptions {
  /**
   * `"light"` (default): `Performance.getMetrics` twice per span plus CDP
   * Network events. `"trace"` also records a Chrome trace per page (paint /
   * GPU / CPU samples), streamed to `outDir` — tens of MB a page.
   */
  level?: "light" | "trace";
  /**
   * `forceGc: true` collects garbage twice at every span boundary, so memory
   * deltas are what the step retained rather than what it had not yet
   * freed. Slow, and it changes timing.
   */
  memory?: { forceGc?: boolean };
  /** Record JS/CSS byte coverage per page (unused-code analysis). */
  coverage?: boolean;
  /** Add per-selector style stats to the trace. Implies `level: "trace"`. */
  cssSelectorStats?: boolean;
  /**
   * Write each page's full lightbringer report (and trace / coverage
   * artefacts when enabled) to `<outDir>/<slug>.json`. The crawl report
   * keeps a trimmed copy and the relative path. Defaults to
   * `chaosbringer-perf` when `level` is `"trace"`, since a trace has to be
   * streamed somewhere; otherwise no sidecar files are written.
   */
  outDir?: string;
  /** Measure chaos actions too (default true). `false` = page-load spans only. */
  actions?: boolean;
}

/**
 * One measured span — a page load or a chaos action — as lightbringer
 * reports it, plus the key it is grouped by across runs.
 *
 * `network.requests`, `network.byInitiator` and `network.thirdParty.byDomain`
 * keep their top five entries; the totals still count every request, and the
 * full lists are in the per-page sidecar when `perf.outDir` is set. Fields
 * that were not measured are absent, never 0: `interaction` only exists when
 * the span contained an interaction, `frames` only with enough frames to
 * describe, `render.paintMs` / `gpuMs` only at trace level.
 */
export interface PerfSpanReport extends Omit<SpanReport, "budget"> {
  /**
   * `<urlPattern> :: <kind>`, stable from one run to the next. `urlPattern` is
   * the page's pathname with id-like segments replaced by `:id` (no origin,
   * query or hash). `kind` is `load` for the page load and
   * `<type> <selector ?? target>` for an action (`scroll` for a scroll).
   */
  key: string;
  /**
   * Names of the faults active during this span, sorted and deduplicated;
   * absent when none was. A fault counts when it took effect inside the
   * span's window:
   * - a network `faultInjection` rule that fired on a request made while the span
   *   was open (its `name`, or its pattern when unnamed — the same label as
   *   `faultInjections[].rule`);
   * - a lifecycle fault that fired before or during the span on the same page
   *   visit — its effect (a CPU throttle, wiped storage) lasts for the rest
   *   of the visit, so every later span of that page carries it too;
   * - every runtime fault the crawl installs (`clock-skew`, `flaky-fetch`, …):
   *   the fault script is on every page, so every span is tagged;
   * - `server:<kind>` for each server-side fault event whose trace id one of
   *   the span's requests carried (needs `traceparent`).
   *
   * `CrawlPerfSummary.degradation` compares spans of one key with and
   * without each fault.
   */
  faults?: string[];
}

/**
 * What the previous action on this page cost — the slice of its span a driver
 * or advisor can weigh the next step by (`DriverStep.lastActionPerf`,
 * `AdvisorContext.lastActionPerf`).
 *
 * Picked from `PerfSpanReport` rather than listed again, so a field keeps its
 * meaning and its unit in one place. Read as of the step, not at page end:
 * a request the action started that is still in flight counts toward
 * `requestCount` without its bytes, so `encodedKB` can be lower than the
 * report's figure for the same span.
 *
 * Absent — never zeroed — when there is nothing measured to report: perf is
 * off or `perf.actions` is false, this is the page's first step, or the
 * previous action's span was not recorded. `interaction` is absent when the
 * action caused none, exactly as on the span — and often when it did: the
 * browser reports an interaction only after the paint that ends it, which
 * under the default `networkidle` settle usually lands after the span closed.
 * The report's copy of the span, read at page end, has it.
 *
 * `key` is the action's perfKey, which contains its selector: the providers
 * shipped here never put it into a prompt (see `DriverProviderInput`).
 */
export type LastActionPerf = Pick<PerfSpanReport, "key" | "durationMs" | "interaction"> & {
  cpu: Pick<PerfSpanReport["cpu"], "blockingMs" | "longTaskCount">;
  network: Pick<PerfSpanReport["network"], "requestCount" | "encodedKB">;
};

/**
 * One `CrawlerOptions.perfBudgets` rule.
 *
 * `match` is a glob over the whole `perfKey` (`<urlPattern> :: <kind>`):
 * `*` matches any run of characters, including none and including `/` and
 * spaces; every other character is literal, and the glob must match the
 * entire key. `"/cart* :: click *"` is every click on `/cart` and below;
 * `"* :: load"` is every page load; `"*"` is every span.
 *
 * `budget` is keyed by lightbringer's budget metrics (`durationMs`,
 * `blockingMs`, `interactionMs`, `encodedKB`, `requestCount`, `layoutCount`,
 * `droppedFrames`, …). A metric the span did not measure (no interaction,
 * paint without trace level) is skipped, not failed.
 *
 * `exact: true` makes `match` a literal perfKey instead of a glob. The rules
 * read from an `emit-budgets` file are exact: a key whose selector holds a
 * `*` (`[class*="btn"]`) would otherwise, as a glob, also match other keys
 * and impose its budget on them.
 */
export interface PerfBudgetRule {
  match: string;
  budget: Partial<Record<BudgetMetric, number>>;
  exact?: boolean;
}

/** A vital across the crawl's pages: its distribution and the page that did worst. */
export interface CrawlVitalSummary {
  p50: number;
  p75: number;
  worst: { value: number; url: string };
}

/**
 * Crawl-wide view of the per-step measurements, on `CrawlReport.perf`. Built
 * from the spans already in the report, so it adds no measurement, and kept
 * to fixed-size lists so a 500-page crawl does not double the report.
 *
 * `hotInitiators` and `thirdParty` add up each span's lists as the crawl
 * report keeps them — the top five per span (see `PerfSpanReport`) — so a
 * source that was never in any span's top five is missing, and totals are a
 * lower bound. The per-page sidecars under `perf.outDir` have the full lists.
 */
export interface CrawlPerfSummary {
  /**
   * How this crawl's steps settled: `CrawlerOptions.settle`, resolved
   * (`"adaptive"` becomes `{ mode: "adaptive", quietMs: 100 }`). Recorded
   * because the settle mode changes what a span measures — under
   * `networkidle` the crawler's fixed 100 ms pause between actions falls
   * outside the action span, under adaptive the settle is inside it — so
   * spans from crawls settled differently are not comparable. `perf regress`
   * and `perf gate` refuse such comparisons. Absent in reports written before
   * it was recorded, and in a report merged from shards that disagreed.
   */
  settle?: PerfSettleRecord;
  /**
   * `PERF_KEY_VERSION` of the perfKeys in this report. A key's meaning
   * changed once (actions after a navigating click are now keyed by the page
   * they ran on), so the same key string in reports of different versions
   * can name different steps; `perf regress` and `perf gate` refuse to join
   * them. Absent in reports written before it was recorded, which are
   * version 1.
   */
  keyVersion?: number;
  /**
   * The browser the crawl measured with (`browser.version()`, e.g.
   * `153.0.8010.12`). A browser upgrade moves the numbers (Chromium 153 resets
   * CDP's cumulative counters on a cross-document navigation, and its heap
   * starts larger), so `perf regress` refuses to compare reports from
   * different major versions. Absent in reports written before it was
   * recorded.
   */
  browser?: string;
  /**
   * LCP / INP / CLS / TTFB / FCP over the documents that reported each one.
   * A page visit an action navigated away from counts each of its documents
   * (`PagePerfSummary.documents`), under that document's own URL, so `worst.url`
   * is the document the value was measured on, not the page the visit began at.
   */
  vitals: Record<string, CrawlVitalSummary>;
  /** The 10 longest action spans, slowest first. */
  slowestActions: Array<{ key: string; durationMs: number; blockingMs: number; interactionMs?: number }>;
  /** The 10 heaviest request initiators across every span, by request count. */
  hotInitiators: Array<{ frame: string; requestCount: number; encodedKB: number }>;
  /** Third-party traffic per registrable domain across every span, heaviest first (top 10). */
  thirdParty: Array<{ domain: string; requestCount: number; encodedKB: number; busyMs: number }>;
  totals: { spans: number; pages: number };
  /**
   * What each fault cost the steps it hit: the 10 `(perfKey, fault)` pairs
   * whose median span got longest under the fault (by `effectiveMs`, which
   * includes the requests a step fired but did not wait for), longest first. Present
   * only when some key has spans both with and without the same fault.
   */
  degradation?: PerfDegradationEntry[];
  /**
   * Memory that climbs across the repeats of one step — the same `perfKey`
   * seen at least three times in the crawl, in crawl order (the same nav
   * click on every page, a button clicked again and again). lightbringer's
   * `buildTrends` over those repeats: only sustained, distributed growth past
   * the metric's floor is reported, each with `leak: true`. `name` is the
   * perfKey. Spans that created a document (loads, clicks that navigate)
   * are left out: the gauges still count the documents left behind, so a
   * run of navigations climbs on garbage. Present only when some key climbs.
   */
  trends?: MemoryTrend[];
  /**
   * JS / CSS coverage unioned over every measured page of the crawl: a byte
   * counts as used if any page's visit executed it. Present only with
   * `perf.coverage` on. The crawl reaches pages and actions that no
   * hand-written scenario covers, so what stays unused here is a stronger
   * dead-code / over-shipping signal than a union over scenarios. Absent
   * from a report merged from shards: shard reports keep only the totals,
   * and byte ranges cannot be unioned from totals.
   */
  coverage?: { js: CrawlCoverageKind; css: CrawlCoverageKind };
}

/** One side of a degradation comparison: medians over `n` spans. */
export interface PerfDegradationSide {
  n: number;
  durationMs: number;
  /**
   * Median "effective duration": per span, `max(durationMs,
   * network.settledMs)` — how long until the step's own work finished,
   * including requests it fired but did not wait for. Under the default
   * `networkidle` settle a click that fires a fetch closes a few ms after the
   * fetch starts, so a delay fault on that fetch shows here and not in
   * `durationMs`. Requests with no response by report time are not counted
   * (lightbringer's `settledUnfinished`), so it is a lower bound for spans
   * with one.
   */
  effectiveMs: number;
  blockingMs: number;
  requestCount: number;
  /** Median over the spans that had an interaction; absent when none did. */
  interactionMs?: number;
}

/**
 * One `(perfKey, fault)` pair of `CrawlPerfSummary.degradation`. `faulted` is
 * the spans of `key` tagged with `fault`, `clean` the spans of `key` without
 * it (they may carry other faults). `delta` is faulted minus clean, median
 * against median; `interactionMs` only when both sides measured one.
 */
export interface PerfDegradationEntry {
  key: string;
  fault: string;
  faulted: PerfDegradationSide;
  clean: PerfDegradationSide;
  delta: Omit<PerfDegradationSide, "n">;
}

/** One kind (JS or CSS) of `CrawlPerfSummary.coverage`. */
export interface CrawlCoverageKind {
  totalBytes: number;
  usedBytes: number;
  /**
   * usedBytes / totalBytes as a percentage, one decimal. Absent when the crawl
   * saw no resources of this kind (`totalBytes` 0), rather than a misleading 0.
   */
  usedPct?: number;
  /**
   * Up to 10 resources with unused bytes, most unused first. Fully used
   * resources are never listed, so this can be shorter than 10 or empty.
   */
  lowUsage: Array<{ url: string; totalBytes: number; usedBytes: number; usedPct: number }>;
}

/**
 * Page-level measurements that do not belong to one span. Kept small on
 * purpose; the full lightbringer report is the sidecar at `reportPath`.
 */
export interface PagePerfSummary {
  /**
   * web-vitals of the last document the page showed — after a click that
   * navigated, that is the next page's, not `PageResult.url`'s; `documents`
   * has each document's under its own URL.
   */
  vitals: Record<string, VitalSample>;
  /** Per-document vitals, present only when the page went through more than one document. */
  documents?: DocumentReport[];
  network: {
    totalRequests: number;
    totalEncodedKB: number;
    fromCacheCount: number;
    /** Present only when some request went to another registrable domain. */
    thirdParty?: { requestCount: number; encodedKB: number };
    /**
     * lightbringer's network optimisation advice for the page (preconnect,
     * HTTP/2, cache lifetime, compression, redirects, server wait), from the
     * response facts CDP reported; each keeps its first `PERF_PAGE_LIST_CAP`
     * urls. Absent when there was none. The sidecar also has the per-origin
     * stats (`networkAudit.origins`).
     */
    advice?: NetworkAdvice[];
  };
  /**
   * Image weight and lightbringer's media flags, read from the final document
   * when the page finished. `oversized`: images whose intrinsic pixels are at
   * least 4× what their slot shows (CSS px × DPR); `uncompressed`: text
   * resources over 20 KB served with (almost) no compression. The counts count
   * every flagged resource; the lists keep the top `PERF_PAGE_LIST_CAP` by KB,
   * and the sidecar has the full entries. Absent when the page showed no image
   * and nothing was flagged, or when the media read failed; with images but
   * nothing flagged, the counts are a measured 0.
   */
  media?: {
    imageCount: number;
    imageKB: number;
    oversizedCount: number;
    oversized: Array<{ url: string; overFetch: number; kb: number }>;
    uncompressedCount: number;
    uncompressed: Array<{ url: string; kb: number; ratio: number }>;
  };
  /**
   * Render-blocking resources left in the final document's `<head>`:
   * stylesheets for all/screen media and classic `<script src>` without
   * `async` / `defer`. `urls` is the first `PERF_PAGE_LIST_CAP`, stylesheets
   * first. Absent when there were none (or the read failed).
   */
  renderBlocking?: { stylesheets: number; scripts: number; urls: string[] };
  /** True when page JS had already patched `performance.now` before the collector ran. */
  clockPatched?: boolean;
  /** True when the in-page collector never ran; in-page fields are then absent. */
  collectorMissing?: boolean;
  /** Sidecar report path, relative to `perf.outDir`. Present only when `outDir` is set. */
  reportPath?: string;
}

/**
 * Options for `CrawlerOptions.traceparent`. The hook lets the consumer
 * stash the generated trace ID alongside their own per-request data
 * (e.g. for cross-referencing the browser-side action log with a
 * server-side OTel trace).
 */
export interface TraceparentInjectionOptions {
  /**
   * Called once per request *after* the traceparent header is decided.
   * `traceparent` is the full W3C value, `traceId` and `spanId` are the
   * pre-split components (32-hex / 16-hex).
   *
   * If the request already carried a `traceparent` header (e.g. set by
   * an outer middleware), the existing value is forwarded as-is and
   * `existing` is `true`. Consumers can use this to avoid double-counting.
   */
  onInject?: (info: {
    url: string;
    method: string;
    traceparent: string;
    traceId: string;
    spanId: string;
    existing: boolean;
  }) => void;
}

export interface FailureArtifactsOptions {
  /** Directory under which one subdirectory per failure is created. */
  dir: string;
  /** Save the page's HTML (default: true). */
  saveHtml?: boolean;
  /** Save the screenshot (default: true). */
  saveScreenshot?: boolean;
  /** Save the trace up to and including the failing page (default: true). */
  saveTrace?: boolean;
  /** Cap the number of bundles per run (default: unlimited). */
  maxArtifacts?: number;
}

/**
 * One flag of a repro command (`reproCommand`, a bundle's `repro.sh`), with
 * its value unquoted.
 */
export interface ReproFlag {
  flag: string;
  value?: string;
  /**
   * The value names a file or directory the run reads, relative to the
   * directory the crawl ran in. `repro.sh` runs from its bundle, so it writes
   * these as absolute paths.
   */
  path?: true;
}

/** `record` captures responses to a HAR file; `replay` serves them back. */
export type HarMode = "record" | "replay";

export interface HarConfig {
  /** Filesystem path to the HAR file. */
  path: string;
  mode: HarMode;
  /**
   * When replaying and a request has no match in the HAR, fall through to the
   * network (`"fallback"`, default) or fail it (`"abort"`).
   */
  notFound?: "fallback" | "abort";
}

import type { ErrorCluster } from "./clusters.js";
export type { ErrorCluster };

// Network / lifecycle / runtime fault types now live in
// @mizchi/playwright-faults — re-exported here for backwards compatibility
// (and to satisfy CrawlerOptions / CrawlReport references in this file).
import type {
  Fault,
  FaultDecision,
  FaultInjectionStats,
  FaultRule,
  FaultSchedule,
  IframeAction,
  IframeFault,
  IframeFaultStats,
  LifecycleAction,
  LifecycleFault,
  LifecycleFaultStats,
  LifecycleStage,
  RuntimeAction,
  RuntimeFault,
  RuntimeFaultStats,
  StorageScope,
  UrlMatcher,
} from "@mizchi/playwright-faults";

export type {
  Fault,
  FaultDecision,
  FaultInjectionStats,
  FaultRule,
  FaultSchedule,
  IframeAction,
  IframeFault,
  IframeFaultStats,
  LifecycleAction,
  LifecycleFault,
  LifecycleFaultStats,
  LifecycleStage,
  RuntimeAction,
  RuntimeFault,
  RuntimeFaultStats,
  StorageScope,
  UrlMatcher,
};

// LifecycleStage, StorageScope, LifecycleAction, LifecycleFault re-exported above
// from @mizchi/playwright-faults.

/**
 * Configuration for coverage-guided action selection.
 *
 * Off by default. When `enabled`, the crawler:
 *   1. Attaches a V8 precise-coverage collector to every page via CDP.
 *   2. After each chaos action, computes the set of functions newly executed
 *      since the previous action.
 *   3. Filters that set against a global "already-seen" set; the residual is
 *      the truly novel contribution of that action.
 *   4. Stores `targetNovelty[(url, selector)] += novelCount`.
 *   5. On the next visit (same or different page), multiplies each action
 *      target's weight by `1 + boost · log(1 + targetNovelty[key])`.
 *
 * No extra RNG draws — the seed sequence is unchanged. The action sequence
 * still differs from a no-feedback run because the weight inputs to
 * `weightedPick` differ, so reproducibility is a tuple of `(seed, this
 * config)`.
 */
export interface CoverageFeedbackOptions {
  /** Master switch. Default: false (no coverage hooks attached). */
  enabled: boolean;
  /**
   * Multiplier applied via `1 + boost · log1p(score)`. `0` disables the
   * weight bias (coverage still tracked / reported). `1` gives a gentle
   * bias; `2` (default) noticeably reorders actions; `4` aggressively
   * concentrates picks on the top-scoring targets.
   */
  boost?: number;
  /** Cap top-N novel targets emitted in `report.coverage`. Default: 20. */
  topN?: number;
}

/**
 * Coverage summary attached to `CrawlReport.coverage` when
 * `coverageFeedback.enabled` was true.
 */
export interface CoverageReport {
  /** Total distinct V8 function fingerprints executed during this run. */
  totalFunctions: number;
  /** Number of pages whose visit yielded at least one new function. */
  pagesWithNewCoverage: number;
  /**
   * Top action targets by historical novelty score, sorted desc. Capped by
   * `topN`. The `selector` is the same one chaosbringer uses to pick the
   * target — useful when interpreting which interactions are pulling weight
   * up across pages.
   */
  topNovelTargets: Array<{
    url: string;
    selector: string;
    score: number;
  }>;
}

// LifecycleFaultStats, RuntimeAction, RuntimeFault, RuntimeFaultStats re-exported above
// from @mizchi/playwright-faults.

export interface ActionWeights {
  /** Weight for navigation links (default: 3) */
  navigationLinks?: number;
  /** Weight for buttons (default: 2) */
  buttons?: number;
  /** Weight for form inputs (default: 1) */
  inputs?: number;
  /** Weight for interactive elements with aria roles (default: 2) */
  ariaInteractive?: number;
  /** Weight for elements with visible text (default: 1.5) */
  visibleText?: number;
  /** Weight for scroll actions (default: 0.5) */
  scroll?: number;
}

export interface PageError {
  /**
   * - `console`: a `console.error`, or the browser logging a failed resource.
   * - `network`: a request that failed at the transport level.
   * - `exception`: an error the page's own code threw and nothing caught.
   * - `unhandled-rejection`: a promise the page's code left rejected.
   * - `invariant-violation`: a declared invariant failed.
   * - `navigation`: the crawler's own navigation of the page failed
   *   (`page.goto: net::ERR_EMPTY_RESPONSE at …`, a load timeout). The page
   *   threw nothing: its status (`error` / `timeout`) is the finding, and
   *   this is why. Not a JS exception: not in `summary.jsExceptions` nor
   *   under `--strict`. An older version recorded it as `exception`.
   * - `crash`: the page's renderer process died (`page.on("crash")`); the
   *   page's status is `error`, and the run always fails on it.
   */
  type:
    | "console"
    | "network"
    | "exception"
    | "navigation"
    | "crash"
    | "unhandled-rejection"
    | "invariant-violation";
  /**
   * The error's text. Free of the ANSI colour codes Playwright puts in its
   * own errors (a `navigation`, an `invariant-violation` whose check threw
   * on a Playwright call); what the page itself logged or threw is kept as
   * it wrote it. A `navigation` error's stops before Playwright's call log,
   * which stays in `stack`.
   */
  message: string;
  url?: string;
  stack?: string;
  timestamp: number;
  /** Name of the invariant that failed (only for invariant-violation errors). */
  invariantName?: string;
  /**
   * The file a console error's "Failed to load resource: …" is about (only
   * for that browser message, which names no URL itself). `message` stays as
   * the browser wrote it, so the error's cluster is the same with or without.
   */
  resourceUrl?: string;
  /**
   * The HTTP status of the response a console "Failed to load resource:
   * the server responded with a status of …" line is about, when that is a
   * subresource or API request (not the page's own document, which is the
   * page's `statusCode` and, at 404 / 5xx, a dead link). With `method`, what
   * `summary.httpErrors` and `--fail-on-http` count. `message` is untouched,
   * so the error's cluster key is the same as before this field.
   */
  status?: number;
  /** The request's method (`GET`, `POST`, …), with `status`, and on a `network` error. */
  method?: string;
  /**
   * The fault this error is the browser's echo of: the name of the fault
   * rule (as `faultInjections[].rule` names it) that answered or aborted the
   * request, or `server:5xx` for a server-side fault. Such an error is left
   * out of the summary counts, the clusters and the exit rules (see
   * `CrawlerOptions.strictCountsFaultEchoes`). Matched by request: a real
   * 500 from the same endpoint is not tagged. Set on a console line when the
   * response it is about arrives, which is almost always before the line; an
   * `onError` hook can see one without it when it is not.
   */
  causedByFault?: string;
  /**
   * Only on a `navigation` error, when the navigation followed a redirect
   * inside the crawl (same origin) and where it pointed is what failed. The
   * message names the URL navigated to, not the target that failed, so this
   * is what tells a start URL whose redirect target is down from a site
   * that is not there. A redirect to another origin whose host failed (an
   * SSO that is not up) is no error at all: it is an off-site redirect,
   * recorded in `PageResult.offsiteNavigations[].failed`, and the page a
   * success.
   */
  redirected?: true;
  /**
   * Only on an `invariant-violation` that `invariants.noOffsiteRedirect()`
   * raised, whatever it is named: the violation is about the page's
   * off-site redirects, which `--github-annotations` and scan's
   * `open-redirect` otherwise report from the navigations themselves.
   */
  offsiteRedirect?: true;
}

/**
 * Assertion that must hold on every page the crawler visits. Failures are
 * surfaced as PageError with type "invariant-violation".
 *
 * The `check` function may return false, throw, or return a string describing
 * the violation. Returning true (or void) means the invariant holds.
 */
export interface Invariant {
  /** Human-readable identifier used in error messages. */
  name: string;
  /** Check the invariant. Return false / throw / return a string to fail. */
  check: (ctx: InvariantContext) => boolean | string | void | Promise<boolean | string | void>;
  /**
   * When to evaluate. Default: "afterActions".
   *
   * `afterVisit` runs once at the end of every visit, also on a page the
   * crawler stopped at (it redirected off-site, its load failed) where the
   * other two never run. `ctx.page` may show another site or an error page
   * there: check what the crawl recorded (`ctx.offsiteNavigations`,
   * `ctx.errors`), not the DOM.
   */
  when?: "afterLoad" | "afterActions" | "afterVisit";
  /** Restrict to URLs matching this matcher (regex literal or regex string). Omit to run on every page. */
  urlPattern?: UrlMatcher;
  /**
   * Optional peer dependencies of chaosbringer the check imports when it runs,
   * as `axe()` does axe-core and `visualRegression()` pixelmatch and pngjs.
   * The crawler (when it is constructed) and `scenarioLoad` (when it is
   * called) resolve each from where chaosbringer is installed, before any
   * browser starts, and throw `MissingPeerError` naming the ones that do not
   * resolve: without it, every page failed this invariant on the missing
   * package. A dependency the check imports from the caller's own code needs
   * no entry.
   */
  peers?: readonly string[];
}

export interface InvariantContext {
  /** Playwright Page object — use this to query the DOM / evaluate. */
  page: import("playwright").Page;
  /** URL of the page being checked. */
  url: string;
  /** Errors collected on this page so far. */
  errors: readonly PageError[];
  /**
   * This page's off-site navigations so far (`PageResult.offsiteNavigations`).
   * Set by the crawler; absent where no crawl recorded any (`scenarioLoad`).
   */
  offsiteNavigations?: readonly OffsiteNavigation[];
  /**
   * Mutable, run-scoped key/value bag shared between invariants. The same
   * `Map` instance is passed to every invariant on every page during a run,
   * so invariants can carry state across pages and detect trans-page issues
   * (state-machine transitions, monotonic counters, set-membership
   * regressions). Reset at the start of each `crawler.start()` call.
   */
  state: Map<string, unknown>;
}

export interface PerformanceMetrics {
  /** Time to first byte */
  ttfb?: number;
  /** First contentful paint */
  fcp?: number;
  /** Largest contentful paint */
  lcp?: number;
  /** Total blocking time approximation */
  tbt?: number;
  /** DOM content loaded */
  domContentLoaded?: number;
  /** Full page load */
  load?: number;
}

/** Keys of PerformanceMetrics that a budget can target. */
export const PERF_BUDGET_KEYS = [
  "ttfb",
  "fcp",
  "lcp",
  "tbt",
  "domContentLoaded",
  "load",
] as const satisfies ReadonlyArray<keyof PerformanceMetrics>;

export type PerfBudgetKey = (typeof PERF_BUDGET_KEYS)[number];

/**
 * Per-metric budget (in ms). A page whose measured metric exceeds the budget
 * is recorded as an invariant violation named `perf-budget.<metric>`, which
 * forces a non-zero exit and shows up in the diff section.
 */
// An interface rather than a type alias so the public name stays an
// interface (declaration merging, hover text); the keys come from
// PERF_BUDGET_KEYS so the two cannot drift.
// biome-ignore lint/suspicious/noEmptyInterface: extends the derived record on purpose
export interface PerformanceBudget extends Partial<Record<PerfBudgetKey, number>> {}

/**
 * Why a budgeted metric was not measured on a page (`BudgetUnmeasured.reason`):
 * - `capped`: the load settle hit its cap, so no paint was awaited (the page
 *   was still waiting on the network, or long tasks alone or request churn
 *   kept it busy for 5 s: never idle);
 * - `hidden`: the document was hidden or prerendering, and reports no paint;
 * - `stalled`: content was visible, and frames stopped for longer than the
 *   wait for its first contentful paint (a presentation stall over 1 s);
 * - `not-presented`: content was visible, frames ran, and the browser still
 *   reported no first contentful paint (it did not count what was expected);
 * - `no-content`: the page showed nothing that paints contentfully (a blank
 *   shell, content clipped or off-screen), or reported no LCP candidate;
 * - `no-collector`: LCP / TBT need lightbringer's collector, which a
 *   caller-owned page (`testPage()`) or `setContent` does not have;
 * - `not-reported`: the browser did not report it (TTFB, DOMContentLoaded,
 *   load), or the page could not be read (it did not answer, or navigated
 *   during the paint check);
 * - `under-read`: measured, but a larger image loaded and was not presented
 *   before frames stopped, so `lcp` is an earlier, smaller candidate.
 */
export type BudgetUnmeasuredReason =
  | "capped"
  | "hidden"
  | "stalled"
  | "not-presented"
  | "no-content"
  | "no-collector"
  | "not-reported"
  | "under-read";

/** A `performanceBudget` metric this page did not measure (`PageResult.budgetUnmeasured`). */
export interface BudgetUnmeasured {
  metric: PerfBudgetKey;
  reason: BudgetUnmeasuredReason;
  /** The reason, for a reader. */
  message: string;
}

/** Supported network throttling presets applied via CDP. */
export type NetworkProfile = "slow-3g" | "fast-3g" | "offline";

/**
 * `CrawlerOptions.settle`: `"networkidle"` (default, the crawler's historic
 * waits), `"adaptive"`, or a number — adaptive with that quiet window in ms.
 * See `settle.ts`.
 */
export type SettleMode = "networkidle" | "adaptive" | number;

/** A resolved `SettleMode`, as recorded in `CrawlPerfSummary.settle`. */
export type PerfSettleRecord = { mode: "networkidle" } | { mode: "adaptive"; quietMs: number };

export const NETWORK_PROFILES = ["slow-3g", "fast-3g", "offline"] as const satisfies ReadonlyArray<NetworkProfile>;

export interface PageResult {
  url: string;
  /**
   * Outcome of the navigation, not the page overall. A page can have
   * `status: "success"` but still contain console errors / exceptions /
   * unhandled rejections — check `hasErrors` or `errors.length` to
   * judge page health.
   */
  status: "success" | "error" | "timeout" | "recovered";
  statusCode?: number;
  loadTime: number;
  errors: PageError[];
  /**
   * True when `errors` holds an error other than a fault echo
   * (`PageError.causedByFault`), as `summary.pagesWithErrors` counts.
   * Computed once when the result is built.
   */
  hasErrors: boolean;
  warnings: string[];
  metrics?: PerformanceMetrics;
  links: string[];
  screenshot?: string;
  /**
   * The external URLs the crawler kept this page from navigating to: links
   * and redirects to another origin, including a step it backed out of
   * (`ActionResult.leftSiteTo`) and the page's own `redirectedTo`. Absent
   * when none was blocked. `offsiteNavigations` holds the same entries, in
   * the same order, with what started each.
   */
  blockedNavigations?: string[];
  /**
   * Each of `blockedNavigations`, with where it left from, what started it
   * and whether the target came from the page's own URL: what
   * `invariants.noOffsiteRedirect()`, the report's off-site navigation list
   * and scan's `open-redirect` finding read. Absent when none was blocked.
   */
  offsiteNavigations?: OffsiteNavigation[];
  /** Recovery info if page was recovered from error */
  recovery?: RecoveryInfo;
  /**
   * Where the page went when it left for another origin on its own: its URL
   * redirected there (a server 3xx, followed even when the other host then
   * failed to load), or a script or `<meta http-equiv="refresh">` sent it
   * there (the crawler blocked that navigation, so it names the URL that was
   * blocked, never the browser's error page). The crawler stops there: the
   * result carries no links, actions or perf, none of the other site's
   * errors, and the redirect counts as a blocked external navigation. An
   * `afterVisit` invariant still runs, and can fail the page
   * (`invariants.noOffsiteRedirect()`).
   */
  redirectedTo?: string;
  /**
   * Where the page's URL redirected to when that URL matches
   * `excludePatterns` (a /plus that redirects to /plus/login). The crawler
   * stops there, as for `redirectedTo`, but it is not a blocked external
   * navigation. Not set when the page's own URL is excluded too (a
   * `testPage()` of an excluded URL is crawled as asked).
   */
  excludedTo?: string;
  /**
   * The response's content type when the URL answered 2xx with a declared
   * type that is not HTML (an Atom feed, a JSON file). A response with no
   * type is crawled: the browser sniffs it, and so does the crawl. The browser shows its own
   * viewer for it, so the crawler stops there: no errors, links, actions or
   * perf, which would all be the viewer's.
   */
  contentType?: string;
  /** How this page was discovered */
  discoveryMethod?: DiscoveryMethod;
  /** URL of the page that linked to this page */
  sourceUrl?: string;
  /** Element that linked to this page */
  sourceElement?: string;
  /**
   * Server-side fault events that fired while this page was active.
   * Pre-computed view of `report.serverFaults` filtered by `pageUrl`.
   * Populated only when `chaos({ server: { mode: "remote" } })` was set
   * AND faults were observed on this page; absent otherwise.
   *
   * References are shared with `report.serverFaults[]` and with
   * `ActionResult.serverFaultEvents[]` — no duplication. Treat events as
   * read-only: mutating one observed here mutates the other views too.
   */
  serverFaultEvents?: ServerFaultEvent[];
  /**
   * The page-load span: `page.goto` through `afterLoad` faults and
   * invariants to the metrics read. Present only with `perf` on.
   */
  perf?: PerfSpanReport;
  /** Page-level perf extras (vitals, network totals). Present only with `perf` on. */
  perfPage?: PagePerfSummary;
  /**
   * How many of this page's settles (its load and each action) hit their cap
   * instead of going quiet. Present only with `settle` adaptive, where 0 is a
   * measurement; under `networkidle` there is nothing to count.
   */
  settleCapped?: number;
  /**
   * The load's first contentful paint, its FCP vital or a larger LCP image
   * was still unreported after the load, and the crawler waited for the
   * browser to present it: after the load span closed (no span window moves),
   * before the budget check and the first action. Present only when something
   * was pending or the wait changed a metric. `outcome` `reported` means the
   * late value is in `metrics` (and `perfPage.vitals`); `frames` and
   * `timeout` mean `stillPending` did not come within the bound (5 frames at
   * normal cadence, 8 in all, 1 s; `timeout`: frames stopped for longer).
   * `changed` gives each metric the wait changed as [first read, final].
   */
  paintWait?: PaintWaitRecord & {
    changed?: Partial<Record<"fcp" | "lcp" | "tbt", [number | null, number | null]>>;
  };
  /**
   * Metrics `performanceBudget` names that this load did not measure, or
   * measured as an earlier LCP candidate (`under-read`), each with why. A
   * note, never a violation: the budget was not checked for them, and the
   * exit code does not change. Present only when there is one.
   */
  budgetUnmeasured?: BudgetUnmeasured[];
  /**
   * A service worker controlled the page when its visit ended. Recorded only
   * when `faultInjection` rules are configured, because it is what decides
   * whether they could see the page's requests. A request the worker takes
   * never reaches the page's route; what reaches the network is the worker's
   * own request (`resourceType` `"fetch"`).
   *
   * - `"routed"` — the crawl's own context, where the rules see the worker's
   *   requests too. Only what it answers from its own cache, without a
   *   request, escapes them.
   * - `"unrouted"` — the rules see none of the requests the worker takes:
   *   `testPage()` on a page in your context, which the crawler does not
   *   route, an attached browser, or a crawl run with
   *   `PLAYWRIGHT_DISABLE_SERVICE_WORKER_NETWORK` set (Playwright then hands
   *   a worker's requests to no route at all).
   *
   * `unfiredFaults` and the run-end warning name it for a network rule that
   * matched nothing, rather than blaming the pattern. `runtimeFaults` patch
   * `fetch` in the page, ahead of the worker, and fire either way.
   */
  serviceWorker?: "routed" | "unrouted";
}

/**
 * What started an off-site navigation (`OffsiteNavigation.trigger`):
 * - `click`: a crawler step went to a URL the page wrote: a link or a form
 *   to another origin, a button whose handler sets `location` to a fixed
 *   URL (a share button). The user asked to go there. A link straight to
 *   another origin is never clicked at all (`ActionResult.blockedExternal`);
 * - `script`: a script navigated the page (`location.href = …`,
 *   `location.replace()`, a form it submitted) when no step was running,
 *   or while one ran, to a target taken from the page's own URL (a
 *   "Continue" button that follows `?next=`: `reflected` is set);
 * - `meta-refresh`: a `<meta http-equiv="refresh">` or a `Refresh` header;
 * - `server-redirect`: a URL of the site answered with a redirect (3xx) to
 *   another origin: the page's own, or one a step went to (a form posted to
 *   an endpoint that redirects);
 * - `frame`: an iframe navigating off-site, not the page itself.
 *
 * `click`, `script` and `meta-refresh` are told apart by the browser's own
 * reason for the navigation (CDP `Page.frameRequestedNavigation`); a page
 * without CDP (a non-Chromium page handed to `testPage()`) reports both
 * of the last as `script`, and a step's navigation by its target alone.
 * A navigation that starts while a step runs is the step's, even when a
 * timer the page set earlier started it.
 */
export type OffsiteNavigationTrigger = "click" | "script" | "meta-refresh" | "server-redirect" | "frame";

/** One off-site navigation of a page (`PageResult.offsiteNavigations`). */
export interface OffsiteNavigation {
  /**
   * The URL the navigation left: the page's, or the one it showed when a
   * step ran. For a `server-redirect`, the site's URL that answered with
   * the redirect (a step's form posted to `/login?next=…`), which is what
   * `reflected` is read from.
   */
  from: string;
  /** The off-site URL it went to. */
  to: string;
  trigger: OffsiteNavigationTrigger;
  /**
   * Where `to` appears in `from`, when it does: a query parameter (`param`
   * names it) or the fragment, as written or URL-decoded. A redirect to a
   * URL its own address carries is an open redirect: whoever writes the
   * link picks where it sends the user.
   */
  reflected?: { in: "query"; param: string } | { in: "fragment" };
  /**
   * The error the off-site target failed with (`net::ERR_CONNECTION_REFUSED`),
   * when a redirect to it did not load. The page is not failed for it: the
   * host that failed is not the crawled site.
   */
  failed?: string;
}

export interface RecoveryInfo {
  /** URL that caused the error */
  failedUrl: string;
  /** Error that triggered recovery */
  error: string;
  /** URL recovered to */
  recoveredTo: string;
  /** Recent actions before failure */
  recentActions: ActionResult[];
  /** Timestamp of recovery */
  timestamp: number;
}

/**
 * Where an element is, and whether a click would actually reach it.
 *
 * A description (`button "Continue to delivery"`) reads identically whether
 * the button is live or sitting under a consent banner that will eat the
 * click, so a picker told only the description has to guess. Every fact
 * here is something the browser already knows, measured inside the scrape
 * that was happening anyway: one `getBoundingClientRect` and one hit test
 * per target, of which there are at most 50.
 *
 * Absent on a `scroll` target, and on everything when the scrape itself
 * failed and the crawler fell back to scrolling.
 */
export interface TargetGeometry {
  /** Viewport-relative box, from `getBoundingClientRect`. */
  bbox: { x: number; y: number; width: number; height: number };
  /**
   * The box has area and overlaps the viewport, which is the condition for
   * the hit test below having run. **Not a reason to skip a target**:
   * Playwright scrolls an element into view before acting on it, so an
   * off-screen control is perfectly clickable.
   */
  inViewport: boolean;
  /**
   * What `elementFromPoint` returns at the probe point, when that is
   * neither the target, one of its descendants, nor one of its ancestors
   * — i.e. the thing that will receive the click instead. Reported as the
   * hit element's text plus an identifier, e.g.
   * `Accept cookies <div#consent-backdrop>`.
   *
   * **Only ever set when `inViewport` is true.** Absent therefore means
   * "nothing found on top", not "nothing is on top": for an off-screen
   * target there is nothing to hit-test against yet.
   *
   * The probe point is the centre of the box's *visible* part, so for a
   * target taller than the viewport it can differ from the centre
   * Playwright clicks after scrolling.
   */
  coveredBy?: string;
  /**
   * `pointer-events: none` — a click aimed here passes through to
   * whatever is behind. Deliberately narrow: a low opacity is *not*
   * folded in, because an `opacity: 0.01` button is fully clickable and
   * the click works. Whether a control was visible enough for a user to
   * have clicked it is a separate question from whether the click lands,
   * and only the second one lives here.
   */
  inert: boolean;
}

export interface ActionTarget {
  selector: string;
  role?: string;
  name?: string;
  weight: number;
  /**
   * What the crawler will do with it. `input` is filled, `select` is set
   * to one of its own options, the rest are clicked.
   */
  type: "link" | "button" | "input" | "select" | "interactive" | "scroll";
  /** For links, the href attribute */
  href?: string;
  /**
   * For inputs, the string to type — shaped to suit the field's type, since
   * `fill()` rejects a value the control will not keep (a date field will not
   * take "test input"). Absent for every other kind of target.
   */
  fillValue?: string;
  /**
   * For a `<select>`, the option value to set — one the page itself
   * offered. Absent for every other kind of target.
   *
   * Separate from `fillValue` because they are different operations:
   * `fill()` throws on a `<select>` and `selectOption` throws on an
   * `<input>`, so one field carrying both would be a value whose meaning
   * depends on a second field.
   */
  selectValue?: string;
  /** Where it is and whether a click reaches it. See `TargetGeometry`. */
  geometry?: TargetGeometry;
  /**
   * How the scrape numbered it (`tag:a:3`, `role:tab:0`): the key the
   * accessibility snapshot is joined to the scrape by (`aria-targets.ts`).
   */
  peerKey?: string;
  /**
   * The accessibility snapshot's description of it, with state and where it
   * sits: `button "Pay" — in dialog "Checkout"`. Set with `ariaTargets`.
   */
  ariaDescription?: string;
  /** The snapshot's ref for it, valid until the next snapshot. */
  ariaRef?: string;
}

export interface ActionResult {
  /**
   * `clear` is a fill that emptied the field rather than writing to it.
   * Reported apart from `input` because a trace carries no fill value:
   * with one label for both, a report cannot say whether a step put text
   * into a field or took it out, and those break different things.
   */
  type: "click" | "scroll" | "hover" | "navigate" | "input" | "select" | "clear";
  target?: string;
  selector?: string;
  /**
   * The value this action set, when it came from a fixed list the page
   * offered — today only a `select`.
   *
   * Deliberately not populated for a fill. A fill value is generated, and
   * a trace that carried one would be recording a string the crawler
   * invented; `tracingDriver`'s `fillValueFor` hook exists because that
   * value is the caller's to supply. An option value is not invented, so
   * it can be recorded, and a recipe can then replay the step without a
   * hook at all.
   */
  value?: string;
  success: boolean;
  error?: string;
  blockedExternal?: boolean;
  /** True when the action was skipped because the target URL is owned by another shard. */
  shardSkipped?: boolean;
  timestamp: number;
  /**
   * W3C trace-ids of requests triggered while this action was executing.
   * Format: 32 lowercase hex chars per id (the traceparent's trace-id segment).
   * Populated only when `chaos({ traceparent: true })` is set. Absent for
   * actions that triggered no requests (scroll, hover) or when traceparent
   * injection is off.
   */
  traceIds?: string[];
  /**
   * Server-side fault events whose `traceId` is in `traceIds[]`. Pre-
   * computed view of `report.serverFaults` per action.
   *
   * Populated only when ALL of:
   *   - `chaos({ traceparent: true })` was set, AND
   *   - `chaos({ server: { mode: "remote" } })` was set, AND
   *   - at least one fault's traceId matched a traceId captured by THIS
   *     specific action.
   * Otherwise absent — including the case where `report.serverFaults` is
   * non-empty but no event joined to this action's `traceIds[]`.
   *
   * References are shared with `report.serverFaults[]` and with
   * `PageResult.serverFaultEvents[]` — no duplication. Treat events as
   * read-only: mutating one observed here mutates the other views too.
   */
  serverFaultEvents?: ServerFaultEvent[];
  /**
   * This action's span: from just before the action ran to just after it
   * returned, including the crawler's own settle (the post-click
   * `networkidle` wait, or the adaptive settle after every action). It covers the
   * same interval that collects `traceIds`. Present only with `perf` on and
   * `perf.actions` not false; a skipped action records no span.
   */
  perf?: PerfSpanReport;
  /**
   * Where the action took the page when that was another origin (a same-site
   * link that redirected off-site). The crawler went back; the step carries
   * no perf (it measured the other site), and the redirect counts as a
   * blocked external navigation.
   */
  leftSiteTo?: string;
  /**
   * Where the action took the page when that URL matches `excludePatterns`
   * (a link that redirected onto an excluded login page). The crawler went
   * back; the step carries no perf. Links straight to an excluded URL are
   * never clicked.
   */
  excludedTo?: string;
  /**
   * Where the action took the page when that URL is not an HTML document (a
   * link to an Atom feed or a JSON file, which the browser shows in its own
   * viewer). The crawler went back; the step carries no perf.
   */
  openedFile?: string;
  /**
   * True when the page's URL was different after the action: it followed a
   * link, changed route through the History API, or changed the hash. The
   * action's span then measured loading that view. Absent when it stayed put.
   */
  urlChanged?: true;
}

/**
 * One entry in a cluster-level diff between two runs. `before` is the count in
 * the baseline report; `after` is the count in the current report. New clusters
 * have `before: 0`; resolved clusters have `after: 0`.
 */
export interface ClusterDiffEntry {
  key: string;
  type: PageError["type"];
  fingerprint: string;
  before: number;
  after: number;
}

/**
 * One entry in a page-level diff. A page is considered "failed" when it has
 * any errors, or its navigation ended in `error` / `timeout`. Pages appear in
 * the diff only when their failed/clean state differs between runs.
 */
export interface PageDiffEntry {
  url: string;
  /** null when the page did not exist in the baseline. */
  before: { errors: number; status: PageResult["status"] } | null;
  /** null when the page was not visited in the current run. */
  after: { errors: number; status: PageResult["status"] } | null;
}

/**
 * Diff between a baseline report and the current report. Produced by
 * `diffReports(prev, curr)`, attached to the current report as `report.diff`
 * when a baseline was supplied.
 */
export interface ReportDiff {
  /** Path the baseline was loaded from, if known. */
  baselinePath?: string;
  /** Seed of the baseline run — useful for asserting like-vs-like. */
  baselineSeed: number;
  /** Clusters present in the current run but not the baseline. */
  newClusters: ClusterDiffEntry[];
  /** Clusters present in the baseline but not the current run. */
  resolvedClusters: ClusterDiffEntry[];
  /** Clusters present in both runs (with potentially different counts). */
  unchangedClusters: ClusterDiffEntry[];
  /** Pages that are failing in the current run but were clean in the baseline (or not visited). */
  newFailedPages: PageDiffEntry[];
  /** Pages that were failing in the baseline but are clean / absent in the current run. */
  resolvedFailedPages: PageDiffEntry[];
}

export interface CrawlReport {
  baseUrl: string;
  /** Seed used for random action selection (for reproducibility). */
  seed: number;
  /**
   * Copy-pasteable CLI invocation that reproduces this run. Only includes
   * CLI-expressible options. Fault rules (network, lifecycle, runtime,
   * iframe) and invariants set in code have no flag; the command then ends
   * in a comment that counts and names them (`# + 1 fault rule not
   * expressible on the CLI: api-500`), since the command alone reruns
   * without them. A `chaosbringer scan` chaos crawl's report holds the
   * `chaosbringer scan … --faults <fault>` command that reruns it instead.
   */
  reproCommand: string;
  startTime: number;
  endTime: number;
  duration: number;
  pagesVisited: number;
  /** Every `PageError` of `pages`, fault echoes (`PageError.causedByFault`) included. */
  totalErrors: number;
  /** The pages' console warnings (`PageResult.warnings`); not `warnings`. */
  totalWarnings: number;
  blockedExternalNavigations: number;
  recoveryCount: number;
  pages: PageResult[];
  actions: ActionResult[];
  summary: CrawlSummary;
  /** Per-rule fault injection stats (present only when rules were configured). */
  faultInjections?: CrawlFaultInjectionStats[];
  /**
   * Requests parked by a `hang` fault — the ones with no `releaseAfterMs`.
   * The crawler aborts them when it tears down a page it owns, and before
   * `testPage()` hands a page it does *not* own back to the caller;
   * `ChaosCrawler.release()` does it on demand for a caller driving the page
   * itself. Present only when at least one request was held — a non-zero
   * count means the app was left waiting on a promise that never settled
   * during the run, which is usually the point.
   */
  heldRequests?: number;
  /**
   * Per-fault lifecycle fault stats (present only when `lifecycleFaults` was
   * configured). One row per `LifecycleFault`, regardless of how many pages
   * matched.
   */
  lifecycleFaults?: LifecycleFaultStats[];
  /**
   * Per-fault runtime fault stats (present only when `runtimeFaults` was
   * configured). Counts are accumulated across every page visit's
   * `window.__chaosbringerRuntimeStats` snapshot.
   */
  runtimeFaults?: RuntimeFaultStats[];
  /**
   * Per-fault iframe-load fault stats (present only when `iframeFaults` was
   * configured). Counts are accumulated across every page visit's
   * `window.__chaosbringerIframeFaultStats` snapshot.
   */
  iframeFaults?: IframeFaultStats[];
  /**
   * Coverage-feedback summary (present only when `coverageFeedback.enabled`
   * was true). Reports total V8 functions executed, how many pages produced
   * new coverage, and the top-N action targets by historical novelty.
   */
  coverage?: CoverageReport;
  /**
   * Stable digest of every function fingerprint the run executed (present
   * only when `coverageFeedback` was enabled). Two runs sharing a digest ran
   * the same code — which is how the model pipeline detects plans that the
   * model calls distinct states but that exercise identical code.
   */
  coverageFingerprint?: string;
  /**
   * Action-advisor activity (present only when `advisor` was configured).
   * Reports the provider, attempt + success counts, and one row per pick
   * the advisor actually made — useful for auditing which crawl decisions
   * were model-driven vs heuristic-driven.
   */
  advisor?: AdvisorReport;
  /**
   * Errors grouped into clusters by fingerprint (type + normalised message).
   * Use `ErrorCluster.count` to triage noisy runs where the same issue fires
   * repeatedly. Always populated, even when empty.
   */
  errorClusters: ErrorCluster[];
  /** Echo of the HAR config used for this run, if any. */
  har?: HarConfig;
  /** Diff against a baseline report, present only when a baseline was supplied. */
  diff?: ReportDiff;
  /**
   * What was set up wrong for the run, not what it found: a fault rule that
   * never fired, a sitemap that could not be read, a network profile that did
   * not apply, a driver that threw, a missing baseline (`RunWarning.code`).
   * Always set on a crawl's report, empty when there is nothing to say;
   * absent from one an older version wrote. The run passes with warnings
   * unless `--fail-on-warnings` (`ExitCodeOptions.warnings`) is set. Not the
   * pages' console warnings, which `totalWarnings` counts.
   */
  warnings?: RunWarning[];
  /**
   * Drift signal for `--trace-replay` runs. Present only when traceReplay
   * was set. Reports how many of the recorded trace actions resolved
   * cleanly against the current UI vs. drifted (selector missing, threw,
   * etc.) — surfaces UI drift before stale traces silently start producing
   * meaningless replays.
   */
  replayFidelity?: ReplayFidelity;
  /**
   * Server-side fault events ingested via response headers (present only
   * when `chaos({ server: { mode: "remote" } })` was set and the server
   * was emitting `x-chaos-fault-*` headers via `@mizchi/server-faults`).
   * Flat list across the whole run; consumers join by `traceId` for
   * per-action correlation.
   */
  serverFaults?: ServerFaultEvent[];
  /**
   * Crawl-wide perf summary (present only when some page was measured, i.e.
   * `perf` was on). See `CrawlPerfSummary`.
   */
  perf?: CrawlPerfSummary;
}

export interface ReplayFidelity {
  /** Total trace actions attempted (excludes meta + visit entries). */
  totalActions: number;
  succeeded: number;
  /** Recorded selector did not resolve / element not visible. */
  selectorMissing: number;
  /** Recorded action had no selector (e.g. scroll fallback). */
  noSelectorRecorded: number;
  /** Replay threw (e.g. navigation timeout, click timeout). */
  threw: number;
}

export interface AdvisorPick {
  url: string;
  reason: "novelty_stall" | "invariant_violation" | "explicit_request";
  chosenSelector: string;
  reasoning: string;
}

export interface AdvisorReport {
  provider: string;
  callsAttempted: number;
  callsSucceeded: number;
  picks: AdvisorPick[];
}

export interface CrawlSummary {
  successPages: number;
  errorPages: number;
  timeoutPages: number;
  recoveredPages: number;
  /**
   * Pages with an error other than a fault echo (`PageError.causedByFault`),
   * independent of navigation status: `PageResult.hasErrors`.
   */
  pagesWithErrors: number;
  consoleErrors: number;
  networkErrors: number;
  /**
   * Errors the page's own code threw (`PageError.type: "exception"`). Not
   * the crawler's own navigation failing (`navigation`), which is counted
   * as the page's `errorPages` / `timeoutPages`.
   */
  jsExceptions: number;
  /**
   * Renderer crashes (`PageError.type: "crash"`), one per crashed page. A
   * crashed page's status is `error`, so it is in `errorPages` too.
   * Absent from a report an older version wrote.
   */
  crashes: number;
  unhandledRejections: number;
  invariantViolations: number;
  /**
   * Subresource and API responses that answered 4xx / 5xx (`PageError.status`),
   * a subset of `consoleErrors`. Not the pages' own documents: those are
   * `recoveredPages` and `discovery.deadLinks`. Absent from a report an older
   * version wrote.
   */
  httpErrors?: HttpErrorSummary;
  /**
   * Errors that were the browser's echo of a fault the run injected
   * (`PageError.causedByFault`), and are not in the counts above. Absent
   * from a report an older version wrote.
   */
  faultEchoes?: number;
  avgLoadTime: number;
  avgMetrics?: {
    ttfb: number;
    fcp: number;
    lcp: number;
  };
  /**
   * Pages per `performanceBudget` metric that the budget could not be checked
   * on (`PageResult.budgetUnmeasured`). Present only when a page has one.
   */
  budgetUnmeasured?: Partial<Record<PerfBudgetKey, number>>;
  /** Discovery metrics - how links were found */
  discovery?: DiscoveryMetrics;
}

/** `CrawlSummary.httpErrors`. */
export interface HttpErrorSummary {
  /** Every 4xx / 5xx response counted. */
  total: number;
  /** Status 400–499. */
  "4xx": number;
  /** Status 500 and up. */
  "5xx": number;
  /** Count per status code, e.g. `{ "404": 2, "500": 1 }`. */
  byStatus: Record<string, number>;
}

/** How a URL was discovered */
export type DiscoveryMethod = "initial" | "extracted" | "clicked" | "navigated";

/** Entry in the crawl queue with source tracking */
export interface QueueEntry {
  url: string;
  /** URL of the page where this link was found */
  sourceUrl: string;
  /** How this link was discovered */
  method: DiscoveryMethod;
  /** Element text/selector that contained the link */
  sourceElement?: string;
}

/** Metrics about how links were discovered */
export interface DiscoveryMetrics {
  /** Links found via extraction (parsing HTML) */
  extractedLinks: number;
  /** Links discovered via click actions */
  clickedLinks: number;
  /** Unique pages reached */
  uniquePages: number;
  /** Dead links found with their sources */
  deadLinks: DeadLinkInfo[];
  /** SPA-related issues (expected errors from client-side routing) */
  spaIssues: SpaIssueInfo[];
}

/** Information about a SPA-related issue */
export interface SpaIssueInfo {
  /** The URL that had the issue */
  url: string;
  /** Type of issue */
  type: "routing-404" | "internal-error" | "hydration-error";
  /** Error message */
  message: string;
  /** Pattern that matched as SPA */
  matchedPattern: string;
}

/** Information about a dead link */
export interface DeadLinkInfo {
  /** The broken URL */
  url: string;
  /** HTTP status code */
  statusCode: number;
  /** Where the link was found */
  sourceUrl: string;
  /** Element that contained the link */
  sourceElement?: string;
  /** How it was discovered */
  method: DiscoveryMethod;
}

export interface CrawlerEvents {
  onPageStart?: (url: string) => void;
  onPageComplete?: (result: PageResult) => void;
  onError?: (error: PageError) => void;
  onAction?: (action: ActionResult) => void;
  onProgress?: (visited: number, total: number) => void;
  onBlockedNavigation?: (url: string) => void;
  /** The browser was bound (`bind`): where clients can attach. */
  onBind?: (bound: import("./browser-bind.js").BoundBrowser) => void;
  /** A `failureArtifacts` bundle was written for `result`, at `bundleDir`. */
  onFailureBundle?: (bundleDir: string, result: PageResult) => void;
}

/**
 * Server-side fault ingestion mode. Phase 1 supports `"remote"`: the server
 * runs in a different process and emits `x-chaos-fault-*` response headers
 * via `@mizchi/server-faults`'s `metadataHeader` option. chaos() listens for
 * those headers and surfaces the events on `CrawlReport.serverFaults`.
 */
export interface ChaosRemoteServer {
  mode: "remote";
  /** Header prefix to look for. Default `"x-chaos-fault"`. */
  responseHeaderPrefix?: string;
}

export interface ServerFaultEvent {
  /** Trace-id from the response headers (W3C traceparent's trace-id segment). */
  traceId?: string;
  /**
   * Flat camelCase attrs mirroring `@mizchi/server-faults`'s `FaultAttrs`.
   * Aliased to `ServerFaultEventAttrs` (the parser's own type) so adding a
   * new fault kind is a single edit instead of two — see
   * `server-fault-events.ts` for the canonical shape.
   */
  attrs: ServerFaultEventAttrs;
  /** Wall-clock ms when chaos observed the response. */
  observedAt: number;
  /** URL of the page that triggered the request. */
  pageUrl: string;
}

/** A rule's `FaultInjectionStats` in a crawl's report. */
export interface CrawlFaultInjectionStats extends FaultInjectionStats {
  /**
   * The browser's echoes of this rule's faults: console "Failed to load
   * resource" lines and `network` errors about a request it answered
   * (`PageError.causedByFault`). Present only when non-zero.
   */
  echoes?: number;
  /**
   * Set on a rule that matched nothing when its pattern names WebSocket URLs:
   * only `ws:` / `wss:` ones, or ones the run's pages opened. Network faults
   * route HTTP requests, and Playwright's routes do not see WebSocket
   * traffic, so the rule could not have matched them; `report.warnings` says
   * so (`fault-websocket`).
   */
  webSocket?: FaultWebSocketReach;
}

/** `CrawlFaultInjectionStats.webSocket`. */
export interface FaultWebSocketReach {
  /** WebSocket connections the run's pages opened whose URL the pattern matches. */
  connections: number;
  /** The first of them. */
  first?: string;
  /** The pattern can only match `ws:` / `wss:` URLs. */
  webSocketOnly: boolean;
}

/** Configuration for Playwright Test integration */
export interface ChaosTestOptions {
  /**
   * What a relative URL given to `chaos.crawl()` / `chaos.testPage()`
   * resolves against. Unset, the Playwright config's `baseURL` is used — the
   * one `page.goto` resolves against. An absolute URL is used as given.
   */
  baseUrl?: string;
  /** Maximum pages to visit per test */
  maxPages?: number;
  /** Maximum actions per page */
  maxActionsPerPage?: number;
  /** Patterns to ignore */
  ignoreErrorPatterns?: string[];
  /** Block external navigation */
  blockExternalNavigation?: boolean;
  /**
   * Fail the test on a run `chaosbringer --strict` would exit 1 on, by the
   * same `getExitCode(report, { strict: true })`: an error or timed-out page,
   * an invariant violation, a console error, a JS exception, an unhandled
   * rejection. `chaos.crawl()` and `chaos.testPage()` throw once the run is
   * over, after `crawl()` has attached its report. Without it the fixture
   * fails nothing on its own; assert on the result.
   */
  strict?: boolean;
  /**
   * Count the browser's echo of an injected fault under `strict` too; see
   * `CrawlerOptions.strictCountsFaultEchoes`.
   */
  strictCountsFaultEchoes?: boolean;
  /**
   * Fail the test when the run has warnings (`CrawlReport.warnings`, or
   * `chaos.warnings()` after `testPage()`): a fault that never fired, a
   * driver that threw. `strict` alone does not fail on them.
   */
  failOnWarnings?: boolean;
  /** Action weights */
  actionWeights?: ActionWeights;
  /** Per-step performance measurement; see `CrawlerOptions.perf`. */
  perf?: boolean | PerfOptions;
  /** How each step settles; see `CrawlerOptions.settle`. */
  settle?: SettleMode;
  /**
   * Seed for action selection and fault probabilities; see
   * `CrawlerOptions.seed`. One crawler serves the whole test, so its
   * `crawl()` and `testPage()` calls draw from one sequence.
   */
  seed?: number;
  /** Assertions run on every page; see `CrawlerOptions.invariants`. */
  invariants?: Invariant[];
  /**
   * Network faults (`faults.status(503, …)`, …); see
   * `CrawlerOptions.faultInjection`. On `testPage()` they are routed on your
   * page, and stay routed for the rest of the test.
   */
  faultInjection?: FaultRule[];
  /** Page-lifecycle faults; see `CrawlerOptions.lifecycleFaults`. */
  lifecycleFaults?: LifecycleFault[];
  /**
   * JS-runtime faults; see `CrawlerOptions.runtimeFaults`. On `testPage()`
   * they are an init script installed on your page before it navigates, and
   * stay on it for the rest of the test.
   */
  runtimeFaults?: RuntimeFault[];
}
