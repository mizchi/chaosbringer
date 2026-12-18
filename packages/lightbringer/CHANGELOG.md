# Changelog

## Unreleased

### Features

* **Request chains.** Each span's `network` gets `waterfall` when a request waited for another past the first wave: the critical path (each request's `edge`, `parser` / `script` / `await`, inferred from its CDP initiator and timing, its gap after its parent and the code that issued it) and `advice` (`parallelize`, `serial-chain`, `batch`, `preload`, `start-with-import`, each with the code to change and `estimatedMs`, how much sooner the span's requests would finish with that chain changed). `Initiator` gets `url`, `line`, `fn` and, while async stacks are on, `async`. To tell a dependent chain, the recorder reads small JSON answers to fetches and keeps hashes of their values on the record (`responseValueHashes`), never in the report; `SessionOptions.responseValues: false` reads no body. The summary prints a `↳ chain` block under `net` when there is advice. Absent otherwise, so other spans' JSON is unchanged. Report-only: no budget, median or `regress`. See [Request chains](https://github.com/mizchi/chaosbringer/blob/main/packages/lightbringer/README.md#request-chains-networkwaterfall).
* **Per-span layout shift.** Every span reports `layoutShift` (`score`, `count`, `inputExcludedCount`, `maxValue`, top 5 `sources` with a `tag#id.class` selector and rects) from the Layout Instability API, zero-filled when nothing shifted and absent when the browser does not support `layout-shift`. `score` is the span's sum of non-input shifts, not CLS. `layoutShift` is a span budget metric, is aggregated in `<slug>.median.json` (`layoutShift.score`), and is compared by `regress` (floor 0.01). The summary prints a `cls` line for a step that shifted.
* **LoAF script attribution.** A span's `cpu` gets `loafScripts`, the top 5 script sources behind its long animation frames, each with `source`, `function`, `invoker`, `invokerType`, summed `durationMs` and `forcedLayoutMs`, and `count`. It also gets `forcedLayoutMs`, the span's total forced style + layout across those frames. Both are present only when a LoAF in the span reported scripts, so other spans' JSON is unchanged. They are report-only: no budget, median or `regress`. The summary prints a `↳ loaf` line under `cpu`.
* **What made an interaction slow.** A span's `interaction` gets `scripts`, the top 5 scripts that ran in the worst interaction's window (each with `intersectingMs`, `forcedLayoutMs`, `pauseMs`, `subpart`, and `source`, `function`, `invoker`, `invokerType` unless the script was outside its frame's 5 longest), and `breakdown` (`scriptMs`, `styleAndLayoutMs`, `paintMs`, `unattributedMs`), split as web-vitals 6.2.3 splits INP, except that a frame with no style-and-layout start adds no frame-level style + layout (web-vitals adds `end − 0`). The collector now reads each LoAF's `renderStart` / `styleAndLayoutStart` and every script's `startTime`, `executionStart`, `pauseDuration`, without the 5-script cap. `breakdown` is absent when no long animation frame overlaps the interaction, and `scripts` is also absent when none of those frames ran a script in its window, so other spans' JSON is unchanged. They are report-only: no budget, median or `regress`. The summary prints `↳ culprit` and `↳ split` under `inp`. The page-level `vitals.INP.attribution` keeps web-vitals' `longestScript` (flattened to `longestScript*` fields) and its `total*Duration` fields.
* **Per-request timing, priority and protocol.** Each entry of a span's `network.requests[]` gets, when CDP reported it, `timing` (`queueMs`, `dnsMs`, `connectMs`, `tlsMs`, `sendMs`, `waitMs`, `downloadMs`; a phase that did not happen is absent, not 0; service-worker responses carry no connection / send / wait phases), `protocol`, `priority` (`initial` / `final`, following `Network.resourceChangedPriority`), `earlyHints` and `serverTiming` (parsed `Server-Timing`; absent on a memory-, disk- or prefetch-cache hit or a service-worker response from cache, whose headers describe the original load). The report gets `networkFindings`: `lcpLowPriority` (the LCP image requested below High), `connectionQueued` (a request queued over 50 ms on an HTTP/1.x origin with 6+ other requests to it holding a connection; measured from CDP `requestTime`, so time before it, such as a `page.route` hold, is not counted) and `serverTime` (requests' `Server-Timing` split, longest server wait first); each `connectionQueued` and `serverTime` entry names the `span` its request started in. The summary prints them under `request findings`. Each is absent without data, so reports built from records without it are unchanged; real runs gain these fields on most requests. Report-only: no budget, median or `regress`.

* **Network audit.** The report gets `networkAudit`: per-origin delivery (`origins`: protocols, connections, connection setup time, median server wait) and `advice` (`preconnect`, `http2`, `lcp-priority`, `cache-policy`, `compression`, `redirect`, `server-wait`, each with its origin, requests, measured ms, KB and first urls), from the response's status, connection id, `Cache-Control` / `Expires` / `ETag` / `Last-Modified` / `Content-Encoding` headers and redirect hops the recorder now keeps (`redirectCount` / `redirectMs`; an HSTS upgrade is not a hop), and from `networkFindings`. The summary prints the advice under `network advice`. Absent when no response was recorded, so reports built from records without it are unchanged. Report-only: no budget, median or `regress`.

* **Navigation breakdown and bfcache misses.** The report gets `navigation` for a run that visited one document, and each `documents[]` entry gets its own when it visited more: `type` (Navigation Timing), `activationStart` (only for a prerendered page that was activated, with no breakdown), `redirectCount` / `redirectMs`, `queueMs` / `dnsMs` / `connectMs` / `tlsMs` / `waitMs` of the main frame's Document request, and `bfcache`, the `[{ reason, type }]` of `Page.backForwardCacheNotUsed` (`"disabled"` when the only reason is `--disable-back-forward-cache`). The network capture now enables the `Page` domain, reads the main frame from `Page.getFrameTree`, and records `mainFrame`, `loaderId` and `bfcacheNotUsed` on the main frame's Document requests; the collector's drain carries `navigationType` and `activationStart`. The summary prints a `nav` line per document and a `bfcache` line on a miss. Each field is absent without data. Report-only: no budget, median or `regress`.
* **Cache control and packet loss for a run.** `SessionOptions.cache` (`PERF_CACHE`, `--cache`): `"cold"` clears the browser's HTTP cache when the session starts, `"disabled"` makes every request of the page and its out-of-process iframes skip it. The CLI adds `--cache warm`, which loads the scenario's `url` once, unmeasured, before measuring; an existing spec refuses it. `NetProfile.packetLoss` (`PERF_NET_LOSS`, `--net-loss`, a percent in (0, 100]) drops packets on top of `PERF_NET`'s profile or alone, through `Network.emulateNetworkConditionsByRule`; a profile without a loss still uses `emulateNetworkConditions`. The CLI refuses a `--cache` or `--net-loss` it cannot use, with exit 1, before measuring.
* **Sampling heap profile.** `SessionOptions.heapProfile` (`PERF_HEAP=1`, `--heap`) runs V8's sampling heap profiler from session start to `finish()`, forces a GC, and reports `heapProfile`: `samplingIntervalBytes`, `totalKB` and the `top` 10 functions by live sampled bytes (`function`, `url`, `line`, `column`, `selfKB`). The summary prints the top 5 under `live heap at end`. Absent unless asked. Report-only: no budget, median or `regress`.
* **Per-route vitals for soft navigations.** With `SessionOptions.softNavigations` (`PERF_SOFTNAV=1`, `--soft-nav`) the report gets `softNavigations`, one `{ url, startMs, vitals }` per same-document route change the browser attributed to an interaction (Chromium's `soft-navigation` entries, on by default since 151), with FCP, LCP, INP and CLS measured from its start by web-vitals' `reportSoftNavs`. The collector registers those callbacks in addition to its own (`collectorInitScript({ softNavigations: true })`), so the page's `vitals` are unchanged, and drains `softNavigations` (the latest 50 per document). Off by default: the extra callbacks add event listeners to the page, which `jsEventListeners` counts. The summary prints a line per soft navigation. Absent when the browser reported none or when not asked. Report-only: no budget, median or `regress`.
* **Non-composited animations and layer counts.** `SessionOptions.compositing` (`PERF_COMPOSITING=1`, `--compositing`) reports `compositing`: `nonCompositedAnimations` (`name`, `node`, `unsupportedProperties`, `reasons` decoded from Chromium's `compositeFailed` mask), from `blink.animations` trace events (added to `PERF_TRACE`'s trace, or traced alone), and `layers` (the current document's layer count at `finish()` and its compositing reasons) from the `LayerTree` domain. The summary prints them under `compositing`. Absent unless asked. Report-only: no budget, median or `regress`.

### Bug Fixes

* **The summary's `lcp` line names the LCP element again.** web-vitals 5+ renamed the attribution field `element` to `target`; `vitals.LCP.attribution` now keeps `target` and the line prints it.

## [0.5.1](https://github.com/mizchi/chaosbringer/compare/lightbringer-v0.5.0...lightbringer-v0.5.1) (2026-10-21)

### Bug Fixes

* **The `@playwright/test` peer is `^1.59.0` (was `>=1.50.0`), the floor of the `playwright` lightbringer depends on.** With `@playwright/test` 1.50–1.58, npm installed a second, nested `playwright` under lightbringer, whose browser build did not match the installed browsers ("Executable doesn't exist"). npm now refuses that install (`ERESOLVE`); pnpm and yarn warn about the peer range. The README says how to check for a second copy and pin one. ([#192](https://github.com/mizchi/chaosbringer/pull/192))

### Build

* Built with `vp pack` (Vite+ 1.3.0, which runs tsdown 0.23.1) instead of tsdown 0.23.0. The output files and their names are unchanged; `dist/analyze/index.js` re-exports the same bindings in one statement instead of an import and an export. ([#193](https://github.com/mizchi/chaosbringer/pull/193))

## [0.5.0](https://github.com/mizchi/chaosbringer/compare/lightbringer-v0.4.0...lightbringer-v0.5.0) (2026-10-07)

### ⚠ BREAKING CHANGES

* `web-vitals` ^6 (was ^5).

### Features

* `hostLocale()` is exported from `lightbringer/core`: the host's locale as a valid BCP 47 tag (`en-US@posix` becomes `en-US`).

### Bug Fixes

* **Long tasks before a navigation are kept on Chromium 153 (Playwright 1.63).** The binding call an unloading document makes on `pagehide` no longer reaches node there. The collector now also pushes long tasks, animation frames, span measures and interactions as soon as they are recorded.
* **Render counters of a span that navigated are no longer negative.** Chromium 153 restarts CDP's cumulative counters on a cross-document navigation. A counter that went down is read as what it counted since the restart; `Nodes` stays a plain delta.

### Build

* Built with tsdown instead of tsup, so the type declarations build on TypeScript 7. The output files and their names are unchanged.
* The `playwright` dependency is `^1.59.0`.

## [0.4.0](https://github.com/mizchi/chaosbringer/tree/lightbringer-v0.4.0/packages/lightbringer) (2026-10-01)

lightbringer now lives in [mizchi/chaosbringer](https://github.com/mizchi/chaosbringer/tree/main/packages/lightbringer), where chaosbringer measures every crawl step with it. 0.3.1 was the last release from mizchi/lightbringer.

### Features

* `lightbringer/core`: a runner-agnostic core that does not import `@playwright/test`, with a per-span drain for callers that measure many steps on one page. `lightbringer/fixture` holds the `@playwright/test` fixture; `.` still exports both. ([#150](https://github.com/mizchi/chaosbringer/pull/150))
* Page-level metrics: Web Vitals, layout shifts, render-blocking resources, third-party weight. ([#159](https://github.com/mizchi/chaosbringer/pull/159))
* `PerfSession.requests()`: a snapshot of every captured request, in start order, so a caller can find the span a request started in. ([#175](https://github.com/mizchi/chaosbringer/pull/175))
* Network traffic of out-of-process iframes is counted. ([#164](https://github.com/mizchi/chaosbringer/pull/164))

### Bug Fixes

* A failed request is kept in the span's request list, with its duration up to the failure and `failed: true`. ([#170](https://github.com/mizchi/chaosbringer/pull/170))
* "Uncompressed text" skips content types and extensions that are already compressed, and decides by the CDP MIME type, so binary files served without a type are not flagged. ([#170](https://github.com/mizchi/chaosbringer/pull/170), [#173](https://github.com/mizchi/chaosbringer/pull/173))
* The measurement and settle fixes from chaosbringer's perf evaluation. ([#155](https://github.com/mizchi/chaosbringer/pull/155), [#157](https://github.com/mizchi/chaosbringer/pull/157))
