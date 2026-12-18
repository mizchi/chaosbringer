# lightbringer

Per-step resource measurement for Playwright scenarios.

**Responsibility:** lightbringer measures the resources a Playwright scenario
consumes — at its **initialization** (the initial load) and **between its steps**
(each interaction / transition) — so you can optimize that resource usage. It
breaks each step's cost into **network**, **CPU**, and **render** (plus web-vitals
including INP), so the only way to move a number is to change the implementation,
not how the test waits.

Lighthouse only measures the initial load; lightbringer covers the whole scenario
lifecycle, step by step.

> New here? The [reading guide](docs/guide.md) walks through measuring a scenario
> and reading a real, annotated report line by line — or jump straight to the
> runnable [sample project](examples/sample-project/) (`pnpm exec playwright test
> --config examples/sample-project/playwright.config.ts`).

**In scope:** per-step network / CPU / render / INP / memory load of one scenario,
a median gate for regressions, and a trace drilldown to the responsible code.
**Out of scope (non-goals):** a general always-on profiler, cross-scenario / whole-
suite analysis, and heap-snapshot leak analysis (the retained-object graph — which
object holds what). Memory is measured as a per-step *load* (heap / buffer / DOM /
listener gauges and their per-step delta), not as a retained-graph diff. The
opt-in sampling heap profile (`PERF_HEAP=1`) names the functions that allocated
what stayed live, not who holds it.

```
[perf] measure initial load and a follow-up navigation
  vitals  LCP=120 (good)  INP=48 (good)  CLS=0 (good)  TTFB=12 (good)
  initial-load                  210ms
      net   busy=160ms  18reqs  7waves  680KB
      cpu   block=52ms  longtasks=1  maxTask=52ms  loaf=1/0ms
      render style=7/4.5ms  layout=7/8.9ms  script=56ms  paint=8/1.7ms  gpu=6ms
      mem   heap=12.4MB (+2.1MB)  arraybufs=3  listeners=84 (+6)  docs=+0  domNodes=512
  app-work                       22ms
      ...
  app spans (performance.measure):
    demo-work 20ms  net=0ms/0KB  cpu=0ms
  total network 21 reqs / 681KB
```

## What it measures

Per **span** (one `perf.measure(name, action)` region):

- **web-vitals (attribution build)** — LCP / INP / CLS / TTFB / FCP with attribution.
  LCP is broken into its sub-parts (TTFB / resource load delay / load duration /
  **render delay**) so you can see whether it's server-, resource-, or render-bound,
  and `report.renderBlocking` lists the `<head>` stylesheets / parser-blocking
  scripts standing between navigation and first paint.

  `vitals.LCP.attribution.target` names the LCP element.
- **network** (CDP) — request count, transferred KB, `busyMs` (union of request
  intervals = how long the network was actually busy), and `waves` (approximate
  serial-dependency depth of the waterfall), and how many requests were served
  from cache (`fromCacheCount` — disk / memory / prefetch / SW, no network fetch).
  In a span, a request belongs to the span it **started** in: `requestCount`,
  KB, `waves`, `thirdParty`, `byInitiator` and `requests[]` count it there
  only, with its full duration even past the span's end. `busyMs` alone is
  window-based: a request an earlier span fired that is still running adds the
  part of it that overlaps the span. A request with no response recorded when
  the report is built (in flight, failed or aborted) is listed with
  `durationMs: 0` and `unfinished: true`. `settledMs` is when the span's own
  network work was done: ms from the span start until the last request that
  started in it finished (a failed / aborted one counts at the time it failed),
  over every such request, not only the 20 listed. It can exceed the span's
  `durationMs` — a click whose fetch the settle did not wait for — so
  `max(durationMs, settledMs)` is "how long until this step's work finished".
  Absent when the span started no request. A request still running when the
  report is built is left out rather than given an invented end, and
  `settledUnfinished: true` says so (`settledMs` is then a lower bound, or
  absent). Cross-site iframes count too when they run **out of process** (site
  isolation: headed Chromium, a real Chrome over CDP, `--site-per-process`):
  the session attaches to each iframe's own CDP target, nested ones included,
  and holds it until its Network domain is on, so an iframe's requests read
  the same as when it shares the page's process (see [Caveats](#caveats)).
  A page that polls puts a request in every span. To tell a span's own
  requests from the poll's, an endpoint (origin + path, query dropped) is
  polled around a span when, from 5 s before the span to 5 s after it, at
  least 3 of its fetch / XHR / beacon / EventSource requests each repeat
  the one before within one span (no span started between them): each
  started after the one before was over, and either 30 ms or more after
  it, for the same URL, or after one held open 1 s or more (a long-poll).
  Two exceptions keep a page's own fetches from reading as a poll. A
  request fired in a batch (more than 4 requests to the endpoint fired
  together: each started before the first of the ones before it to end was
  over) does not repeat the request of the batch before it, so batches
  fired one after another are a waterfall, whatever the gap between them.
  And a span whose repeats are all refetches at once, each of a different
  URL (a few URLs each fetched twice), is no retry loop; one URL refetched
  over and over, or refetches with a timer repeat among them, still are.
  A timer repeats many times inside a span; a fetch that each step runs
  again repeats only across steps, so it is not a poll.
  `backgroundRequests` is how many of the span's requests went to an
  endpoint polled with at least 3 of its poll's requests in the 5 s before
  the span, at most what that poll's rate accounts for over the span (rate
  × duration, rounded up, + 1). A span that starts a poll counts none, as
  nothing polled before it, and neither does a span after a burst to the
  same endpoint (a load's 10 GraphQL queries), as a burst is not a poll.
  `foregroundWaves` is `waves` without the requests of endpoints polled
  around the span. A load that starts a 100 ms poll then reads its real
  chain depth rather than one wave per poll, while a chain of pages of one
  endpoint, each fetched as the last one answers, keeps its waves. Absent
  when no such request started in the span; the requests to such an
  endpoint carry `polled: true` (`chaosbringer scan` does not count them
  as a `duplicate-request`: a poll repeats its URL by design). Both
  windows stop at a navigation: the next page's requests, or the previous
  page's, are not this document's poll. `requestCount` and `waves` still
  count everything, so budgets and reports built on them read as before.
  Each request also carries its
  **initiator** (the code or parser that issued it); `network.byInitiator` rolls
  them up so a deep waterfall points straight at the responsible function
  (`get  /App.tsx:244 (6)`) — the network-side analogue of the CPU drilldown.
- **third-party** — the slice of the network served from a registrable domain
  other than the page's: bytes the app didn't ship and network time it didn't
  ask for (analytics, tag managers, ad tech, embedded widgets), broken down per
  domain (`network.thirdParty`). CPU spent by third-party scripts is attributed
  by the drilldown, which classifies each CPU-profiler frame by its script URL.
- **request detail** (CDP) — each entry of a span's `network.requests[]` also
  carries, when CDP reported it (report-only: no budget, median or `regress`):
  - `timing` — `queueMs`, `dnsMs`, `connectMs`, `tlsMs`, `sendMs`, `waitMs`,
    `downloadMs`, from `Response.timing`. `queueMs` runs from the request's
    start until DNS / connect / send began, so it includes queueing, stalling
    and any proxy resolution (there is no proxy phase). A phase that did not happen is
    absent, never 0: CDP's `-1`, DNS / connect / TLS on a reused connection,
    and DNS / connect / TLS / send / wait on a cache hit or any service-worker
    response (even one the worker fetched from the network: the worker's own
    fetch is not recorded). On a service-worker response `queueMs`, when
    present, may also include worker startup and fetch-event dispatch. When
    TLS starts with the connection (as reported for QUIC / h3), there is no
    separate connect phase: `connectMs` is absent and `tlsMs` holds the whole
    handshake.
  - `protocol` — `http/1.1`, `h2`, `h3`.
  - `priority` — `initial`, the chain's first-hop `initialPriority`, and
    `final`, after any `resourceChangedPriority`.
  - `earlyHints: true` — a 103 arrived.
  - `serverTiming` — `name`, `durationMs`, `description` from the
    `Server-Timing` header; absent on a memory-, disk- or prefetch-cache hit,
    and on a service-worker response from Cache Storage or the HTTP cache (or
    of a source CDP did not name): those headers describe the original load.
    A `desc` is cut at 200 characters. On a 304 revalidation Chromium merges
    the 304's headers into the cached response; if the 304 sends no
    `Server-Timing`, the cached response's entries are reported against this
    run's wait.
- **request findings** — `report.networkFindings` names why requests were late
  or slow; the summary prints them under `request findings`. Report-only, like
  the request detail.
  - `lcpLowPriority` — the LCP image, matched by the LCP attribution `url`
    against the request's first- or last-hop URL (the last document's first
    request for it, so a later re-request does not count), was requested below High
    priority; still reported when Chromium raised it later. `fromCache: true`
    marks an image served from cache this run: the low priority cost nothing
    here, but still applies to a cold load. The last document is cut at its
    navigation start (`timeOrigin`), not its commit: a request the outgoing
    page makes for the same URL between the two is taken as the LCP load.
    Matching by the document's `loaderId` would close this window; that
    arrives with the navigation breakdown.
  - `connectionQueued` — a request on an HTTP/1.x origin queued more than
    50 ms while, at some instant during the queue, at least 6 other requests to
    that origin held a connection at once (6 is Chromium's per-host connection
    limit). This finding starts at CDP's `requestTime`: time before it (a
    `page.route` hold, for one) is not counted as queueing. The peak is used rather than the count when the
    queue ends: a socket was just freed, so at that instant the count
    reads 5 even when the pool was full; the cost is that a brief overlap of 6
    during a long queue also fires. Another request counts from the end of its own queue phase (from its
    start when it has no CDP timing), so requests still queued themselves are not
    counted; cache hits and service-worker responses are not counted; up to 5.
  - `serverTime` — requests that sent `Server-Timing`, longest server wait
    (`waitMs`) first, with their total and wait time and entries; requests
    without a `waitMs` (no CDP timing, or a service-worker response) follow, by
    total duration. Failed or unfinished requests whose headers arrived are
    included, with `durationMs` only when they ended; up to 5.
  - Each `connectionQueued` and `serverTime` entry carries `span`, the name of
    the span its request started in (absent when it started outside every
    span); the summary prints it as `in <span>`.
- **network audit** — `report.networkAudit` says how the responses were
  delivered and what to change; the summary prints the advice under
  `network advice`. Report-only, like the request detail; absent when no
  response was recorded.
  - `origins` — per origin, over the responses it sent this run (cache hits
    left out): request count, protocols, distinct connections, DNS + TCP + TLS
    time of the connections it opened (`setupMs`), median server wait and KB.
  - `advice` — each `{ kind, origin, requestCount, ms, kb, urls }`, most
    `ms` first. `ms` is the measured time the fix would remove; `kb` the
    bytes involved. Kinds: `preconnect` (another origin's first connection
    took 100 ms or more), `cache-policy` (a script, stylesheet, font or image
    sent with no lifetime, under an hour, `no-cache` or `no-store`; `ms` is
    the request a repeat visit would make again), `compression` (a text
    response of 2 KB or more without `Content-Encoding`), `redirect` (the
    server's redirect hops; `urls` are the first-hop URLs; Chromium's own HSTS
    upgrade is not a hop), `server-wait` (500 ms or more from sending to the
    first byte), and, from `networkFindings`, `http2` (`connectionQueued`
    per origin) and `lcp-priority` (`lcpLowPriority`). Thresholds are
    `NETWORK_AUDIT_THRESHOLDS`.
  - The caching and compression headers are read only from a response this
    run fetched, as `serverTiming` is. Each request also keeps
    `redirectCount` / `redirectMs` (first hop's start to last hop's start)
    when the server redirected it.
- **cpu** — long task count, total blocking time, heaviest long task, LoAF.
  When a span's (or an app span's) long animation frames reported scripts, it also carries
  (both absent otherwise; report-only: no budget, no regress):
  - `cpu.loafScripts` — the top 5 script sources: `source`, `function`,
    `invoker` / `invokerType` of the longest, summed `durationMs` /
    `forcedLayoutMs` and `count` over the kept scripts. React and other
    delegating frameworks show up as their dispatcher (react-dom), not as
    your component.
  - `cpu.forcedLayoutMs` — the span's total forced style + layout across
    those frames.
- **interaction** (per-step INP) — the worst interaction *inside each span*, split
  into input delay / processing / presentation (Event Timing). web-vitals reports
  one page-global worst INP; this tells you which step was janky and why (e.g. a
  toggle whose 80 ms is almost all presentation = the repaint after it, not the
  handler). `interactionMs` is budgetable.
  When long animation frames overlap the worst interaction, it also carries
  `breakdown`, and `scripts` when one of those frames ran a script in the
  interaction's window. Both are absent when no frame overlaps. Both are
  report-only: no budget, no median, no regress.
  - `interaction.scripts`: the top 5 scripts of the long animation frames
    overlapping `[start, min(processingEnd, nextPaint)]`, where `nextPaint =
    max(start + duration, processingStart)` as web-vitals clamps it
    (processingEnd of the widened processing bounds, first join detail below), counted from
    the interaction's start on (a script after processingEnd still counts, as
    `presentation-delay`), longest in-window time first; the first is the
    culprit. Each has `source`, `function`, `invoker`, `invokerType`,
    `intersectingMs` (in-window time), `forcedLayoutMs` (its forced style +
    layout in the window), `pauseMs` and `subpart` (`input-delay` /
    `processing-duration` / `presentation-delay`). A script outside its
    frame's 5 longest is counted and listed without the four names.
    `subpart` is measured against the widened processing bounds (first join
    detail below), not against the worst entry's input / proc / present shown
    on the `inp` line, so the two can disagree (e.g. `proc ~0` with a culprit
    `in processing-duration`).
  - `interaction.breakdown`: `scriptMs` / `styleAndLayoutMs` / `paintMs` /
    `unattributedMs`, split as web-vitals 6.2.3 splits INP. Forced layout is
    counted in `styleAndLayoutMs`, not in `scriptMs`.

  Details of the join:
  - processing bounds are widened over the events that started inside the
    span and were presented within 8 ms of the worst one (as web-vitals does,
    without the inside-the-span condition). Only interaction events
    (`interactionId > 0`) count, since the collector keeps no others, so a
    non-interaction event in the same frame does not widen the bounds;
  - a frame with no render phase (`styleAndLayoutStart` 0) adds no frame-level
    style + layout. web-vitals adds `end − 0` for such a frame; lightbringer
    adds nothing, so `styleAndLayoutMs` can be far below the page-level
    `totalStyleAndLayoutDuration`;
  - paint is `nextPaint` minus the end of the last frame, as in web-vitals, so
    it is negative when the browser's 8 ms-rounded duration ends before that
    frame does; `unattributedMs` is the remainder of `nextPaint − start`, so
    the four values add up to that. It equals the `inp` line's duration,
    except when the processing start falls after the 8 ms-rounded duration,
    where the split adds up to slightly more;
  - LoAF only reports frames over 50 ms and scripts over 5 ms, so a short
    interaction may have no `scripts` or `breakdown`.

  The page-level `vitals.INP.attribution` keeps:
  - `totalScriptDuration`, `totalStyleAndLayoutDuration`, `totalPaintDuration`,
    `totalUnattributedDuration`;
  - `longestScriptSource` / `Function` / `Invoker` / `InvokerType` /
    `Duration` / `IntersectingDuration` / `Subpart`.
- **frames** (animation smoothness) — a rAF probe records frame cadence, so each
  span reports effective fps, dropped frames (gaps ≥ one 60 Hz frame), and the
  worst hitch (`longestFrameMs`). The render metrics say how much paint/GPU work;
  this says whether it rendered smoothly. `droppedFrames` / `longestFrameMs` are
  budgetable.
- **layoutShift** (per-step layout shift) — the Layout Instability entries inside
  each span: `score` (sum of shift values not caused by recent input), `count`,
  `inputExcludedCount`, `maxValue`, and the top 5 shifted elements (`sources`:
  `selector` as `tag#id.class`, `value` summed over the shifts it took part in,
  `count`, `previousRect` before the first and `currentRect` after the last). Present on every span
  when the browser supports `layout-shift` (zero when nothing moved). This is not
  CLS: CLS is the page's worst session window; the score is a per-step sum.
  `layoutShift` is budgetable (on `score`).
- **render** — style recalc / layout count and time (from CDP
  `Performance.getMetrics` cumulative counters), JS execution time; and, with
  `PERF_TRACE=1`, Paint count/time and **GPU task time** (`gpuMs`) from the trace.
  The drilldown rolls GPU work up per type (GPUTask / RasterTask / …) so a step
  that's cheap on the main thread but GPU-bound is visible. `recalcStyleMs` is the
  **CSS selector-match cost** of a step; the report's `css` profile (selectors ×
  DOM nodes) is the structural cause, and `PERF_CSS=1` + the drilldown name the
  individual costly / wasteful selectors.
- **memory** — per-step memory *load* from `Performance.getMetrics` gauges:
  on-heap JS used + delta (`jsHeapUsedMB` / `jsHeapDeltaMB`), live ArrayBuffer
  count, retained DOM nodes, event-listener count + delta, and document delta. A
  delta that stays positive across repeated runs of the same step is the leak
  signal. Counts (listeners / ArrayBuffers / documents) are the reliable signals;
  heap bytes are noisy unless you force a GC with **`PERF_MEM=1`** (which measures
  the deltas after `HeapProfiler.collectGarbage`, i.e. retained memory only). Note
  byte-level buffer / GPU memory is not observable via CDP — only the ArrayBuffer
  *count* is, so binary / GPU-staging memory shows as a climbing count, not bytes.
  Repeat a step with `perf.measureRepeat(name, action, { times })` and lightbringer
  reports whether memory climbs monotonically across the repeats (`report.trends`,
  flagged `⚠ likely leak`) — the reliable leak signal, since repeating averages out
  the single-step GC noise.

- **media** — image over-fetch (intrinsic px ≫ rendered px — a 1760×626 logo shown
  at 128×46 is 187× too big) and large resources shipped near-uncompressed
  (decoded ≈ encoded), from Resource Timing + the DOM. `report.media`.
- **coverage** (PERF_COV=1) — JS + CSS coverage across the whole scenario: how
  much of each downloaded chunk / stylesheet the run actually executed. Per-chunk
  `usedPct` flags chunks split too coarsely (low usage ⇒ lazy-load / drop
  candidate), and `scripts/coverage.mjs` unions the used byte ranges across every
  scenario to find code **no** scenario touched (dead code / over-shipping).

All times are unified to epoch ms so spans correlate with network / CPU even
across navigations. The in-page collector is **drained at every span boundary**
and, while a session is open, whenever one of its observers reports an entry,
through the CDP binding that also carries what a document unloading mid-span
recorded, so long tasks / LoAF / interactions / frames / app spans of documents
you navigated away from stay in the report. `finish()` takes that down again.
The last session on a CDP session to finish removes the binding (later
documents do not get it). The last session on a page to finish detaches the
current document's collector (it stops emitting and stops its frame probe,
keeping its records, bounded, in the store) and removes the page-level init
script `installCollector` added (the page's sessions share one), so a document
loaded after that has no collector unless a new session starts first (Playwright
1.63 or later; on older versions the script stays on the page, so later
documents still get a collector); a context-level `collectorInitScript()` is
yours and stays. A later `startSession` on the same
page re-attaches the current document, so what it recorded between the two
sessions reaches the new one; pass `excludeCurrentDocument: true` to leave that
document out instead (a session opened right before the navigation it
measures, on a page an earlier session already measured). `Runtime` stays
enabled on the CDP session. In-page code that wants this
document's long tasks reads `window.__perf.longTaskLog` (the latest 10000, never
drained) or `window.__perf.lastLongTaskEnd` (the latest end, never reset), not
`longTasks`, which a session's emit binding keeps empty. `report.vitals` are the
last document's; when a run visits more than one document, `report.documents[]`
lists each one's `{ url, timeOrigin, vitals }`. A span that navigated carries
`navigations`: how many of those documents started inside it (absent when none).
Use it, not `memory.documentsDelta`, to tell a navigating step: under
`PERF_MEM=1` the forced GC at span end collects the document left behind before
the reading, so `documentsDelta` reads 0 on a navigation.

**Navigation.** How each document was navigated to is in `report.navigation`
when the run visited one document, and in each `report.documents[i].navigation`
when it visited more:

| Field | Source | Absent when |
| --- | --- | --- |
| `type` | `PerformanceNavigationTiming.type` (`navigate`, `reload`, `back_forward`, `prerender`) | the collector did not run in the document |
| `activationStart` | ms from `timeOrigin` when a prerendered page was activated | the page was not prerendered; with it, no breakdown follows (the request ran before lightbringer attached) |
| `redirectCount`, `redirectMs` | the main-frame Document request's redirect hops, first hop start to last hop start (an HSTS upgrade is not a hop) | no redirect |
| `queueMs`, `dnsMs`, `connectMs`, `tlsMs`, `waitMs` | the final hop's CDP timing, as in a request's `timing` below (`waitMs` is the server wait) | the phase did not happen (a reused connection has no DNS / connect / TLS; a cache or service-worker response has only the queue) |
| `bfcache` | `Page.backForwardCacheNotUsed`: `[{ reason, type }]`, why the back/forward navigation was not restored; `"disabled"` when the only reason is `BackForwardCacheDisabledByCommandLine` | no miss was observed: not a back/forward navigation, the page was restored (a restored page is the earlier document again, not a new entry in `documents`), or the navigation happened before the session started. Absent does not prove a restore |

The document is joined to the main frame's Document request by order and by
the URL it was navigated to (`PerformanceNavigationTiming.name`, which
`history.replaceState` does not change); a failed attempt and a 204 / 205 are
not candidates, and iframe and out-of-process iframe documents are never
taken. With no matching request (a document loaded before the session started)
only `type` is reported. Playwright launches
Chromium with `--disable-back-forward-cache`, and the default headless shell
never restores a page: to see real bfcache misses, launch the full build with
`chromium.launch({ channel: "chromium", ignoreDefaultArgs: ["--disable-back-forward-cache"] })`.
The summary prints a `nav` line per document and a `bfcache` line on a miss.
Report-only: no budget, median or `regress`.
**Soft navigations (single-page apps, `PERF_SOFTNAV=1`, `--soft-nav`,
`softNavigations: true`).** A same-document route change the
browser attributes to an interaction (a click that pushes a history entry and
repaints the page's content) is a soft navigation: Chromium reports
`soft-navigation` entries by default since 151, no launch flag. The collector
registers web-vitals' callbacks a second time with `reportSoftNavs: true`, as
web-vitals advises, so the page's own `vitals` keep measuring as before, and
`report.softNavigations[]` lists each one in navigation order:
`{ url, startMs, vitals }`. `startMs` is the interaction that started it, ms from
its document's `timeOrigin`; `vitals` are FCP, LCP, INP and CLS measured from
that start, as web-vitals reports them for a soft navigation (no TTFB; an
element that stays across the route change is not repainted, so it does not
count toward FCP / LCP; INP covers only the interactions after it). The latest
50 per document are kept. Absent when the browser reported none, in browsers
without `soft-navigation` entries, and unless asked: the second set of callbacks
adds web-vitals' event listeners to the page, so `jsEventListeners` reads
higher with it on (about 15 per document in this repo's crawl fixture). The
page's collector is installed by its first session, with that session's
choice. A soft navigation is reported once its first paint is presented: one
started right before `finish()` outside a span, with nothing waiting for that
paint, can be missed (a span's settle waits for it). The summary prints a line per soft navigation
under `soft navigations`. Report-only: no budget, median or `regress`.

> **Behaviour change:** `finish()` used to leave the binding, the collector and
> its init script on the page, so the page kept moving its records into a
> binding nobody read, and every session added one more collector script.
> Code that finishes one session, navigates, and only then starts the next
> session on the same page used to get that document measured; it now gets
> `collectorMissing`. Start the session before the `goto`, or install
> `collectorInitScript()` at context level yourself and pass
> `installCollector: false`.

> **Behaviour change:** the collector's store gained `longTaskLog` and
> `lastLongTaskEnd`, which no drain touches. lightbringer's own reports do not
> move: drains still move `longTasks` out, and node receives each long task
> exactly once. chaosbringer's in-page TBT read and adaptive settle used to read
> `longTasks`, which an open session empties as each task is observed, so under
> `--perf` `metrics.tbt` read 0 and the settle ignored long tasks. They read the
> new fields now: `tbt` is real with a session open, an adaptive span whose last
> long task ends within the quiet window waits that window out, and a page whose
> long tasks never leave one caps. Budgets and baselines emitted from such
> crawls before the fix can shift on those steps
> ([chaosbringer's note](https://github.com/mizchi/chaosbringer/blob/main/docs/recipes/perf.md#settling-between-steps---settle)).

### Network data per request (CDP)

What the recorder keeps for each request, from the CDP `Network` events it
listens to on the page's target and each out-of-process iframe's. A redirect
chain is one request, its last hop. A field CDP did not report is absent,
not 0, except `durationMs` and `kb`: an unfinished request reads 0 for both
and is marked `unfinished`, and a failed one reads `kb` 0 and is marked
`failed`.

| data | CDP source | in the report | absent when |
|---|---|---|---|
| URL, resource type, start time | `requestWillBeSent` `request.url`, `type`, `timestamp` / `wallTime` | `requests[]` `url`, `type`, `startOffsetMs` | never |
| initiator (script frame or parser location) | `requestWillBeSent` `initiator` | `requests[]` `initiator`, `byInitiator` | CDP gave none |
| end time, transfer size | `loadingFinished` `timestamp`, `encodedDataLength` | `requests[]` `durationMs`, `kb`; span `busyMs`, `settledMs`, `encodedKB` | `requests[]` fields never: an unfinished request reads `durationMs` 0 and `kb` 0 with `unfinished`; a failed one runs `durationMs` to the failure, with `kb` 0 and `failed`. Span `settledMs` is absent when none of the span's requests finished or failed |
| failure time | `loadingFailed` `timestamp` | `requests[]` `failed`, `durationMs` | the request finished |
| MIME type | `responseReceived` `response.mimeType` | `media.uncompressed`, `networkAudit` (`compression`) | no response |
| served from cache | `responseReceived` `fromDiskCache` / `fromPrefetchCache` / `fromServiceWorker`, `requestServedFromCache` | `fromCacheCount` | fetched from the network; every service-worker response counts as from cache, even one the worker fetched from the network |
| timing phases: queue, DNS, connect, TLS, send, wait, download | `responseReceived` `response.timing` | `requests[]` `timing` | the phase did not happen or does not apply: DNS / connect / TLS on a reused connection; DNS / connect / TLS / send / wait on a cache hit or any service-worker response (which keeps at most queue and download); or CDP sent -1 |
| protocol | `responseReceived` `response.protocol` | `requests[]` `protocol`, `networkAudit.origins[].protocols` | no response |
| connection reused, connection id | `responseReceived` `response.connectionReused`, `connectionId` | `networkAudit.origins[].connections`, `setupMs` | no response |
| HTTP status | `responseReceived` `response.status` | `networkAudit` (only answered requests are audited) | no response |
| priority, initial and final | `requestWillBeSent` `request.initialPriority` (first hop), `resourceChangedPriority` | `requests[]` `priority`, `networkFindings.lcpLowPriority` | CDP gave none |
| 103 Early Hints | `responseReceivedEarlyHints` | `requests[]` `earlyHints` | no 103 arrived |
| `Server-Timing` | `responseReceived` `response.headers` | `requests[]` `serverTiming`, `networkFindings.serverTime` | header not sent, or replayed from cache |
| `Cache-Control`, `Expires`, `ETag` / `Last-Modified` | `responseReceived` `response.headers` | `networkAudit` (`cache-policy`) | header not sent, or replayed from cache |
| `Content-Encoding` | `responseReceived` `response.headers` | `networkAudit` (`compression`) | header not sent, or replayed from cache |
| first-hop URL, redirect hops and time | `requestWillBeSent` `redirectResponse` | `networkAudit` (`redirect`) | not redirected; an HSTS upgrade is not a hop |
| hashes of the answer's values (a Fetch / XHR answered with JSON, 64 KB or less on the wire) | `Network.getResponseBody` after `loadingFinished` | `network.waterfall` advice (`parallelize` / `serial-chain`, `dependent`); the hashes and values are never in the report | another type or size, not JSON, the body was evicted, or `responseValues: false` |

Third-party classification (`thirdParty`) and the per-origin stats are
derived from the URL; request bodies, cookies and request headers are not
recorded, and of response bodies only the hashes above are kept.

### Request chains (`network.waterfall`)

`waves` says a step was serial, not which request waited for which. Each
span's `network.waterfall` links every request the span started (polled ones
left out) to the request it waited for, from its CDP initiator and timing:

- `parser`: the parent's document, stylesheet or module named it
  (`<script src>`, `@import`, a font in `@font-face`, a static `import`).
- `script`: code the parent delivered issued it (the parent's URL is the
  issuing stack frame's).
- `await`: the same script sent it within 50 ms of the parent fetch's end,
  so the code awaited that answer first. This one is inferred from timing.

It keeps the critical path (the chain the span's last request finished at
the end of, up to 15 requests, `depth` counting them all) and `advice`, the
changes that would shorten it, biggest saving first:

| kind | the chain | change |
|---|---|---|
| `parallelize` | one script awaits each answer before the next request, in a loop, or on separate lines with no later URL carrying an earlier answer's value | send them together (`Promise.all`) |
| `serial-chain` | awaits on separate lines where a later URL carries a value only an earlier answer had (`dependent: true`), or whose answers were not read | one server endpoint that walks the chain; or send them together if they are independent |
| `batch` | one response, then several requests from one line | one request for the items |
| `preload` | files found only after another subresource arrived, and their siblings found the same way | `<link rel="preload">` / `modulepreload` in the HTML |
| `start-with-import` | in a step with no document, requests sent only after a script the step loaded arrived | start them beside the `import()` |

`estimatedMs` replays the span's requests with the chain changed: each
keeps its measured duration and its gap after its parent, and the changed
ones are re-parented. Connection queueing is not modelled, so a chain that
queued on HTTP/1.1 reads a smaller saving than its fix gives. A `batch` of
3 or more requests is kept even under 10 ms, since what it saves is
requests; other advice under 10 ms is dropped. A request answered 204 or
sent as a ping is a report to the server, not something to preload.

To tell a dependent chain apart, the recorder reads each small JSON answer
to a Fetch / XHR and keeps hashes of its string and number values
(`responseValueHashes` on the record, never in the report). A later
request depends on an earlier answer when its path or query carries one of
those values and no earlier URL of the chain did (`/api/session?tenant=acme`
after `/api/config` answered `acme`, not `/api/orders?user=me` after
`/api/user?id=me`). `SessionOptions.responseValues: false` reads no body;
chains over separate lines are then `serial-chain`.

The summary prints the path and the advice under the step's `net` line
when there is advice:

```
      ↳ chain  depth=5  critical=345.8ms
          -       /loop  2.7→6.3ms
          script  /api/profile  10.5→94.2ms  load  /loop:2
          await   /api/settings  94.6→178.2ms  load  /loop:2
          await   /api/notifications  178.5→262.1ms  load  /loop:2
          await   /api/stats  263.3→348.5ms  load  /loop:2
        ⇢ parallelize  −252.8ms (est.)  4 reqs  load  /loop:2
```

On the waterfall-shaped patterns of `examples/perf-patterns`
(`pnpm waterfall-eval` there), 12 of 13 slow variants get the advice their
shape calls for, one fixed variant gets advice (`http1-queue-critical`'s
data fetch after its bundle, which a preload does shorten), and the
estimates are within 13% of the measured slow-to-fixed drop (median over
the 10 patterns whose fix saves time rather than requests or queueing).
Report-only: no budget, median or `regress`.

## CLI (no install, no spec)

The fastest way to try it: no dependency to add, no test file to write. Describe
the scenario as JSON and run it with `npx` / `pnpm dlx`. Each step becomes one
measured span.

```jsonc
// scenario.json
{
  "url": "http://localhost:5173",
  "viewport": { "width": 1280, "height": 800 },
  "steps": [
    { "name": "initial-load", "goto": "/", "waitFor": "#app" },
    { "name": "open-cart", "click": "text=Cart", "waitFor": "[role=dialog]" },
    { "name": "pan", "drag": ".map", "by": [-240, -160] }
  ]
}
```

```sh
pnpm dlx lightbringer run scenario.json                 # measure, print the breakdown
pnpm dlx lightbringer run scenario.json --gpu --cov     # real GPU + chunk coverage
pnpm dlx lightbringer run scenario.json --repeat 5 --emit-budgets   # write budgets from the medians
pnpm dlx lightbringer run scenario.json --repeat 5 --gate           # fail if a median exceeds them
```

`--emit-budgets` derives `lightbringer.budgets.json` from the measured medians
— **you never hand-write a number** — and `--gate` fails the run against it.
Each budget is the larger of `ceil(median × 1.25)` and `ceil(median + floor)`:
the floor is an absolute minimum of room per metric (`DEFAULT_BUDGET_FLOORS`:
`durationMs` 34, `scriptMs` 8, `blockingMs` 5, `layoutCount` 2, `recalcStyleMs`
7, `encodedKB` 5, `requestCount` 1, `interactionMs` 16), so a 0 ms `blockingMs`
median gets a budget of 5 ms, not 0, and the medians of a clean `--repeat 3`
(or more) rerun stay within budget; a `--repeat 1` gate can still fail now and
then on one outlier run. `--floor <metric>=<n>`
(repeatable, `n` ≥ 0) sets one floor; `--floor <metric>=0` turns it off. A
malformed `--floor` stops the CLI before anything runs, with exit 1 like its other
usage errors. The file records `{ "headroom", "floors" }` under a `"$emit"` key
next to the slugs; `--gate` reads only the slugs, so a file written before it
gates as before. Step fields: `goto`, `click`, `fill`+`text`, `press`, `drag`+`by`,
`waitFor`, `wait`, and a per-step `settle` (`networkidle` (default) / `load` /
`raf` / a number of ms). Flags: `--repeat N`, `--out DIR`, `--gpu`, `--cpu N`,
`--net slow-3g|fast-3g|4g`, `--net-loss PERCENT`, `--cache cold|warm|disabled`,
`--cov`, `--mem`, `--heap`, `--soft-nav`, `--compositing`, `--css`, `--trace`,
`--headed`.

The CLI bundles Playwright; the browser binary is the only prerequisite
(`npx playwright install chromium`). For CI integration or app-code spans, use the
test fixture below instead.

### Run an existing Playwright spec (reuse your specs + config)

Already have `e2e/*.spec.ts` and a `playwright.config.ts`? Point `run` at a spec
(anything that isn't `.json`) and lightbringer runs it through `playwright test`
with **your existing config** (webServer / baseURL / projects) — measuring every
navigation and interaction, **without editing the spec**:

```sh
pnpm dlx lightbringer run e2e/checkout.spec.ts
pnpm dlx lightbringer run e2e/ --config playwright.config.ts --repeat 5 --emit-budgets
```

It works by injecting a Node loader that swaps the spec's `@playwright/test` `test`
for the auto-instrumented one (the same as `lightbringer/auto`), so each
`page.goto` / `getByRole(...).click()` becomes a span. `--config`, `--repeat`
(→ `--repeat-each`) and the PERF flags (`--cpu/--mem/--heap/--soft-nav/--compositing/--cov/--css/--trace/--net/--net-loss/--cache`)
are forwarded (`--cache warm` is refused: a spec has no URL to load first); `--emit-budgets` / `--gate` work per spec file. Same caveat as
auto-span: a span is one action's own cost, not "until the next assertion".

## Install (test fixture)

```sh
pnpm add -D lightbringer @playwright/test
```

`web-vitals` is pulled in automatically. `@playwright/test` must be 1.59 or later (`^1.59.0`), the floor of the `playwright` lightbringer depends on. Below it, npm refuses the install (`ERESOLVE`); pnpm and yarn only warn about the peer range and install lightbringer's own `playwright` beside yours. Even inside the range, the package manager can resolve the two to different versions, depending on install order. Only the `lightbringer` CLI runs its own `playwright` (the fixture uses yours), so a second copy matters when its browser build is one you have not installed. Check with `npm ls playwright` or `pnpm why playwright`, and pin one version with `overrides` (npm) or `pnpm.overrides` if they differ.

## Usage

Use the extended `test` fixture and measure named steps:

```ts
import { test, expect } from "lightbringer";

test("checkout flow", async ({ page, perf }) => {
  await perf.measure("initial-load", async () => {
    await page.goto("https://app.example.com");
    await expect(page.getByRole("heading")).toBeVisible();
  });

  await perf.measure("open-cart", async () => {
    await page.getByRole("button", { name: "Cart" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
  });
});
```

Reports are written to `perf-results/<title>.run<idx>.json` and a summary is
logged. Put your `waitFor`/`expect` assertions **inside** the action so the span
covers "until the operation is done".

### Auto-span (measure an existing spec, ~1-line change)

To put numbers on a spec you already have, without wrapping anything in
`perf.measure`, import `test` / `expect` from `lightbringer/auto` instead of
`@playwright/test`:

```diff
- import { test, expect } from "@playwright/test";
+ import { test, expect } from "lightbringer/auto";
```

Every navigation and interaction in the spec body — `page.goto(...)` and Locator
actions like `getByRole(...).click()`, `locator(...).fill(...)` — becomes a
measured span automatically (labelled `goto /`, `click #inc`, …). The spec body is
otherwise unchanged. The same `perf-results/*.json` is written and the same PERF_*
flags apply.

Trade-off vs. explicit `perf.measure`: each auto-span covers **one action's own
cost** (the action plus a short settle), not "until your next assertion". When you
need the "until settled" window (e.g. goto **and** wait for the hero to paint as
one span), use the explicit `test` from `lightbringer` and `perf.measure`.

```sh
pnpm exec playwright test                       # measure
PERF_TRACE=1 pnpm exec playwright test          # also save a Chrome trace (Paint / GPU / drilldown)
PERF_CPU=4 pnpm exec playwright test            # throttle CPU 4x (mid-tier device)
PERF_GPU=1 pnpm exec playwright test            # hardware GL (real GPU/paint numbers)
PERF_MEM=1 pnpm exec playwright test            # force GC at span boundaries (retained-only memory deltas)
PERF_CSS=1 pnpm exec playwright test            # capture per-selector style-recalc match stats (in the trace)
PERF_COV=1 pnpm exec playwright test            # record JS+CSS coverage (chunk usage / dead code)
pnpm exec playwright test --repeat-each=5        # multiple runs for median
node node_modules/lightbringer/scripts/median.mjs
```

### CPU & network throttling (find bottlenecks hidden by a fast machine)

A fast dev machine on localhost hides both CPU and network cost.

- **`PERF_CPU=N`** slows the CPU N times (`Emulation.setCPUThrottlingRate`), so
  React re-render storms surface as long tasks. GPU/GL is **not** throttled, so it
  isolates JS/main-thread cost. The test timeout is auto-scaled by N; the global
  `expect()` timeout is not (raise it in config or pass an explicit timeout).
- **`PERF_NET=slow-3g|fast-3g|4g`** emulates a slower network
  (`Network.emulateNetworkConditions`), so payload size and waterfall depth have
  realistic cost (relevant when validating code-splitting / lazy loading).
- **`PERF_NET_LOSS=PERCENT`** drops that percent of packets, (0, 100], on top
  of `PERF_NET`'s profile or alone (no latency or throughput limit). A lossy
  profile is applied with `Network.emulateNetworkConditionsByRule`
  (experimental in the protocol), to every request; without a loss the plain
  `emulateNetworkConditions` is used, as before.
- **`PERF_CACHE=cold|disabled`** sets the HTTP cache for the run. `cold`
  clears the browser's cache when the session starts (`Network.clearBrowserCache`;
  later loads in the run can fill and use it again). `disabled` makes every
  request of the page and its out-of-process iframes skip the cache
  (`Network.setCacheDisabled`). Unset, the cache is left as the context has
  it: a fresh Playwright context starts empty, so a test's first load is cold.
  The CLI adds `--cache warm`: the scenario's `url` is loaded once, unmeasured,
  before the session starts, so the measured steps run from the cache it filled.

### Median (kill the noise)

A single run is noisy (JIT / cache / GC). For regression checks and before/after
comparisons, run N times and take the median:

```sh
pnpm exec playwright test --repeat-each=5
lightbringer-median            # writes <slug>.median.json, prints median (p25..p75)
```

Each number is shown as `median (p25..p75)` — the IQR band, not min..max, so one
bad run doesn't blow up the reported spread. A metric whose IQR is wide relative to
its median is flagged **`!noisy`**: don't trust that median or gate on it without
more runs. On ad-heavy real sites this is common (e.g. `cpu.block` and recalc counts
swing run-to-run while `requestCount` stays stable). The budget gate decides on the
median but warns (`~`) when a budgeted metric is noisy and its IQR straddles the
budget, since the gate could then flip run-to-run.

### Drilldown (find the cause)

When a span's CPU is high, capture a trace and aggregate it within the span
window to see which subsystem and which functions spend the time:

```sh
PERF_TRACE=1 pnpm exec playwright test
lightbringer-drilldown <slug> <spanName>
```

It prints these views: an event-name breakdown (Layout / Paint / FunctionCall /
WebGL / `v8.parseOnBackground` / …), a function **total** time (includes children),
a function **self** time computed from the V8 CPU profiler — the latter is what
pinpoints the actual hot function (e.g. a specific React render), with V8 synthetic
frames like `(idle)` / `(program)` filtered out — a **GPU** rollup (GPUTask /
RasterTask), and **network initiators** (which code issued the span's requests,
straight from the report, so it needs no trace).

Each self-time row is labelled `app` (a frame with a script URL), `harness`
(measurement code: the in-page collector with its bundled web-vitals, Playwright's
injected and utility scripts) or `native` (browser builtins, and URL-less scripts
nothing identifies, such as an app's `eval` without a `sourceURL`). Injected
scripts have no URL, so a frame is recognised by name (`HARNESS_FRAME_NAMES`,
`HARNESS_SCRIPT_MARKERS`) and a marker claims every frame of its script, by V8
`scriptId`. A caller that injects its own helpers passes their function names as
`analyseDrilldown(span, events, { harnessFrames })`, and can reword the
"no SelectorStats" hint with `formatDrilldown(a, { …, selectorStatsHint })`
(chaosbringer points it at its `perf.cssSelectorStats` option).

With `PERF_CSS=1` it also prints **CSS selector match cost** — per-selector style
recalc stats (`disabled-by-default-blink.debug` SelectorStats): the slowest
selectors by match time, and the *wasteful* ones (high `match_attempts`,
`match_count` 0 — re-tested against the DOM on every recalc but never matching,
prime candidates to delete or scope). This is the answer to "the DOM and selector
count are large and style recalc is expensive — which selectors?". Note `PERF_CSS`
instruments every match attempt, so it **inflates** the recalc time; use it to find
*which* selectors and read `recalcStyleMs` from a normal run for the real magnitude.

### App spans (`withSpan`)

To attribute cost to a region of your **application** code, wrap it with
`withSpan`. It emits a standard `performance.measure` (visible in the DevTools
Performance panel too), which lightbringer collects and converts into an
OpenTelemetry-style span, nested inside the operation span by time containment:

```ts
import { withSpan } from "lightbringer";

const stats = await withSpan("loadStats", () => fetchStats(id), { id });
```

Nothing is sent to a server. The `toOtelSpans` output is where an OTLP exporter
could plug in later.

### Custom settle

After an action, lightbringer waits for the page to "settle" before closing the
span. The default waits for two animation frames. Override it per call or per
controller for app-specific readiness (e.g. waiting for a map's `idle` event):

```ts
await perf.measure("pan-map", async () => { /* ... */ }, {
  settle: (page) =>
    page.evaluate(() => new Promise<void>((r) => myMap.once("idle", r))),
});
```

Settle is bounded by `PERF_SETTLE_TIMEOUT` (default 5000ms). If it times out the
span is flagged `capped` and its `durationMs` should not be trusted (read the
network / CPU / render breakdown instead).

### Memory leak trend (`measureRepeat`)

A single step's memory delta can't be told apart from GC noise. To catch a leak,
repeat the same operation and watch whether memory climbs every time:

```ts
await perf.measureRepeat(
  "toggle-panel",
  async () => {
    await page.getByRole("button", { name: "Toggle" }).click();
  },
  { times: 6 },
);
```

Each repeat is recorded as a `toggle-panel#0..#5` span; lightbringer then reports
whether the heap / listener count / DOM nodes / ArrayBuffer count grow
monotonically across them:

```
  memory trends (across repeated steps):
    toggle-panel x6  jsEventListeners 192→212→232→252→272→292  +100 (+20/step)  ⚠ likely leak
    toggle-panel x6  jsHeapUsedMB 12→21.2→30.4→39.6→48.8→58MB  +46MB (+9.2/step)  ⚠ likely leak
```

Run it under `PERF_MEM=1` so each repeat's memory is measured after a forced GC
(retained-only) — that's what makes even `jsHeapUsedMB` resolve into a clean line.
Without it, a trend is not evidence of a leak: the step's own uncollected garbage
climbs too. A button that adds and then removes 20 listeners and 100 nodes per
click read `jsEventListeners` 91→375 without the GC and a flat 29 with it, and was
flagged as a leak every time. Under `PERF_MEM=1` a non-leaking step reports no trend. This stays inside one scenario, so it isn't
the out-of-scope cross-scenario analysis.

**Which code allocated it (`PERF_HEAP=1`, `--heap`, `heapProfile: true`).** A
trend says memory grew; the sampling heap profile says which functions
allocated what was still live at the end. V8's sampling heap profiler
(`HeapProfiler.startSampling`, one sample per 32 KiB allocated on average) runs
from session start to `finish()`, which forces a GC (twice) before reading it,
so collected garbage drops out. `report.heapProfile` is `{ samplingIntervalBytes,
totalKB, top }`, `top` being the 10 functions with the most live sampled bytes:
`{ function, url, line, column, selfKB }` (`line` / `column` are where the
function is defined, 1-based; an unnamed function is `(anonymous)`, V8's own
frames keep names such as `(V8 API)`). The summary prints the top 5 under
`live heap at end`. It is far cheaper than a heap snapshot, but sampled (a small
total is an estimate) and per run, not per step; the page's target only
(out-of-process iframes are not sampled). Sessions overlapping on one page
share V8's one sampler: each reports what was live at its own `finish()`,
sampled since the earliest of them started. Report-only: no budget, median or
`regress`. CDP's `Memory.prepareForLeakDetection` /
`getDOMCountersForLeakDetection` are not used: in Chromium 159 (headless shell
and the full build) the first fails with "Failed to run leak detection" and the
session's later commands then never answer.
### Compositing (`PERF_COMPOSITING`)

`PERF_COMPOSITING=1` (`--compositing`, `compositing: true`) reports
`report.compositing`:

- `nonCompositedAnimations` — the first 20 animations that ran on the main
  thread instead of the compositor (they jank when the main thread is busy):
  `{ name, node, unsupportedProperties, reasons }`. They come from the
  `blink.animations` trace category: added to the trace when `PERF_TRACE` runs
  one, traced alone otherwise (a session that finds the browser already tracing
  for someone else reports no animations). `reasons` names the bits of
  Chromium's `compositeFailed` mask (`CompositorAnimations::FailureReason`, e.g.
  `UnsupportedCSSProperty` for an animated `left`); a bit not in lightbringer's
  table reads `bit N`. `nonCompositedCount` is the total when more than 20
  failed.
- `layers` — the current document's layer count at `finish()` and the
  compositing reasons of up to 200 of its layers, most common first (`{ reason,
  count }`, e.g. `WillChangeTransform`), from the `LayerTree` domain. It is read
  once at the end: `LayerTree.enable` does not survive a cross-process
  navigation and reports a tree only when a frame is drawn, so `finish()` turns
  it on and takes a 1x1 screenshot to draw one.

The summary prints them under `compositing`. Report-only: no budget, median
or `regress`.

### Coverage & chunk-split analysis (`PERF_COV`)

`PERF_COV=1` records JS + CSS coverage across the whole scenario (it doesn't reset
on navigation, so JS accrues over every page and interaction). The per-run summary
shows how much of each chunk the scenario used:

```
  coverage (PERF_COV — scenario-wide):
  js   25.8% used  (547.1/2119.7KB)
       22.7% used  716KB unused  /assets/vendor-maplibre-….js
       17.1% used  286.8KB unused  /assets/vendor-turf-….js
  css  95.4% used  (96.5/101.2KB)
```

Two things to know when reading it:

- **Inline blocks are listed one by one.** Chromium reports each inline
  `<script>` / `<style>` under its page's URL; when a page has several with
  different content they appear as `<page url>#inline-1`, `#inline-2`, … in
  document order (a page with one keeps the bare URL). The same page gets the
  same keys on every visit, so they union across scenarios like a chunk does.
  The blocks are told apart by content, because a coverage entry does not say
  which document it came from. So a script whose content changes per response
  (an inline block embedding a CSRF token or the server time, or a dynamically
  generated external file), loaded twice in one scenario (a reload, a form
  posting back to its own URL), is split into one `#inline-<n>` row per
  response (with the suffix even on an external URL) and its bytes are counted
  once per response.
- **CSS usage is only that of the last document.** Chromium's rule-usage
  tracking (`CSS.stopRuleUsageTracking`) forgets the rules of a document once
  the page navigates away from it. The stylesheets of earlier documents are
  still listed, but with no used rules, so a stylesheet shared with a later
  page only counts what that page used, and one only an earlier page loaded
  reads 0%. Taking a usage delta before each navigation does not fix this
  reliably (whether it lands before the old document is gone is a race), and
  a second tracking session would steal the deltas from Playwright's. JS
  coverage is not affected. For a trustworthy CSS number, keep a scenario to
  one document or measure each page in its own scenario.

To find code that **no** scenario in the suite used (dead code / over-shipping),
run the whole suite with `PERF_COV=1`, then union the per-scenario coverage:

```sh
PERF_COV=1 pnpm exec playwright test
node node_modules/lightbringer/scripts/coverage.mjs --min=30
```

```
[coverage] union across 7 scenario run(s)
  JS  31% used overall  (640/2060KB, 1420KB never used)
    never used by any scenario (dead-code / over-shipping):
        45.2KB  /assets/admin-….js
    under 30% used (split too coarse / lazy-load candidate):
       17.1% used  286.8KB unused  /assets/vendor-turf-….js
```

A byte is "used" if *any* scenario executed it, so a chunk that stays low after
the whole suite is a real split/lazy-load candidate. Notes: measure a **production
build** (`vite build` + `vite preview`) — a dev server ships unbundled modules, so
chunk analysis is meaningless. A framework vendor chunk (react) sitting at ~25% is
expected and not splittable; the actionable signals are feature libs (e.g. turf
only needed for some geo ops) and your own app chunks. Coverage is Chromium-only.

## Budgets (CI regression gate)

Declare an upper bound per span; the build fails when it's exceeded. `scriptMs`
(CDP ScriptDuration) is the recommended bound because it is accurate to ~1ms.

```ts
await perf.measure(
  "open-cart",
  async () => {
    await page.getByRole("button", { name: "Cart" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
  },
  { budget: { scriptMs: 80, blockingMs: 100 } },
);
```

Two gates, same declared budget:

- **Median gate (recommended for CI):** run N times, then `median.mjs` compares the
  median to the budget and **exits non-zero** on violation. Robust against the
  per-run noise of `durationMs` / `blockingMs`.

  ```sh
  pnpm exec playwright test --repeat-each=5
  node node_modules/lightbringer/scripts/median.mjs   # exit 1 if any median > budget
  ```

- **Inline gate (fast local fail):** `PERF_ASSERT=1` fails the test in teardown on
  the single run. Best for stable metrics (`scriptMs`); off by default.

Either way, violations are also printed in the per-run summary (`! budget: ...`).

Span budget fields: `durationMs`, `scriptMs`, `blockingMs`, `encodedKB`,
`requestCount`, `waves`, `busyMs`, `thirdPartyKB`, `thirdPartyRequestCount`,
`layoutCount`, `recalcStyleMs`, `recalcStyleCount`, `nodes`, `jsHeapUsedMB`,
`jsHeapDeltaMB`, `listenersDelta`, `interactionMs`, `droppedFrames`,
`longestFrameMs`, `layoutShift`, `paintCount` / `paintMs` / `gpuMs` (PERF_TRACE only). The memory bounds
(`jsHeapDeltaMB` especially) are only trustworthy under `PERF_MEM=1`; prefer the
count-based `listenersDelta` for a GC-stable gate. For page-global web-vitals,
declare a separate budget once per test:

```ts
perf.setVitalsBudget({ LCP: 2500, INP: 200, CLS: 0.1 });
```

It's gated the same way (median, with noisy warnings).

### Regression gate (baseline-relative)

Budgets are absolute bounds you maintain by hand. The other half of "drive the
optimization" is catching a relative regression without declaring a number — *the
PR made this step 35% slower than main*. Produce a baseline median set, then the
current one, and diff them:

```sh
# baseline (e.g. on main)
PERF_OUT_DIR=perf-baseline pnpm exec playwright test --repeat-each=5
PERF_OUT_DIR=perf-baseline node node_modules/lightbringer/scripts/median.mjs

# current (on the PR)
pnpm exec playwright test --repeat-each=5
node node_modules/lightbringer/scripts/median.mjs

# fail if anything got >15% worse
node node_modules/lightbringer/scripts/regress.mjs perf-baseline perf-results --threshold=0.15
```

```
[regress] baseline perf-baseline  vs  current perf-results  (gate: +15%)

  open-cart
    increment-click / render.scriptMs  2.1 → 133.1  (+6238%)  ✗
    increment-click / cpu.blockingMs    0   → 134    (new)     ✗
    increment-click / memory.jsHeapUsedMB  23.9 → 50.4 (+111%) ✗
    vitals.INP  24 → 152  (+533%)  ~
```

Every tracked metric is lower-is-better, so a regression is an increase past both
the relative gate **and** an absolute floor (so a 1ms→2ms swing isn't flagged as
+100%). A metric that's noisy on either side (wide IQR) is downgraded to a warning
(`~`) — the comparison can't be trusted, add runs. Exits non-zero on any hard
regression, so it drops straight into CI alongside the budget gate.

## CI

[`.github/workflows/lightbringer-perf.yml`](https://github.com/mizchi/chaosbringer/blob/main/.github/workflows/lightbringer-perf.yml) is a working perf gate —
lightbringer measuring its own fixtures — that doubles as the copy-this template.
It installs Playwright through this repo's own
[`.github/actions/install-playwright`](https://github.com/mizchi/chaosbringer/blob/main/.github/actions/install-playwright/action.yml),
which caches apt's archives. Copy that action too (it runs `pnpm exec playwright`
from the repo root; the
[GitHub Actions cookbook](https://github.com/mizchi/chaosbringer/blob/main/docs/cookbook/github-actions.md)
says how to adopt it), or install directly. Either way, keep
`timeout-minutes: 25` on the install step and add 25 to the job's own
`timeout-minutes`, if it sets one. apt's Ubuntu mirror has taken over 10
minutes, and a job timeout that leaves no room for it cancels the job before
the step bound fires.

```yaml
- run: pnpm exec playwright install --with-deps chromium
  timeout-minutes: 25   # fails a stalled apt mirror by name
- run: pnpm exec playwright test <your-specs> --repeat-each=5   # median needs N runs
- run: node node_modules/lightbringer/scripts/median.mjs        # exits 1 on budget violation
```

Two things make it reliable in CI:

- **Gate on the median, not a single run.** `--repeat-each=5` + `median.mjs`
  absorbs JIT/GC/cache noise and prints `median (p25..p75)`; a metric whose IQR is
  wide is flagged `!noisy` and shouldn't gate.
- **CI runners have no GPU** (SwiftShader), so budget the main-thread metrics
  (`scriptMs`, `layoutCount`, `nodes`, `requestCount`, `waves`, `recalcStyleMs`) —
  not `gpuMs`/`paintMs`, which are unreliable there.

To add the **baseline-relative regress gate** (catch "this PR got 15% slower than
main" without hand-set budgets), measure both revisions and diff:

```yaml
- run: pnpm exec playwright test <specs> --repeat-each=5
- run: node scripts/median.mjs            # current → perf-results/*.median.json
- name: baseline from main
  run: |
    git worktree add ../base origin/main
    cd ../base && pnpm install --frozen-lockfile
    pnpm exec playwright test <specs> --repeat-each=5
    PERF_OUT_DIR="$PWD/perf-results" node scripts/median.mjs
- run: node scripts/regress.mjs ../base/perf-results perf-results --threshold=0.15
```

The bench specs here default to their *slow* path (to demonstrate each metric), so
the template passes `BENCH_FIXED=1` to run the optimized path and stay green —
your own specs won't need that.

## API

Four ways to use it, then the full surface for each. The sections above are the
tutorial; this is the lookup.

### Entry points

| import / command | what you get |
| --- | --- |
| `import { test, expect } from "lightbringer"` | extended Playwright fixture exposing **`perf`** (below) — you mark spans with `perf.measure`. Also re-exports everything in `lightbringer/core`. |
| `import { test, expect } from "lightbringer/fixture"` | the same fixture on its own subpath. |
| `import { … } from "lightbringer/core"` | the runner-agnostic core — `startSession`, `PerfController`, `buildReport`, `logSummary`, `checkBudgets`, `collectorInitScript`, `sessionOptionsFromEnv`, `withSpan` / `startSpan`, `toOtelSpans`, `awaitPendingPaint`, the median / gate / regress / drilldown functions, the report types — with **no `@playwright/test` import** (a plain `playwright` `Page` + `CDPSession` is enough; see [Core](#lightbringercore-no-test-runner)). |
| `import { test, expect } from "lightbringer/auto"` | same `test`, but every `page.goto` / Locator action becomes a span automatically — no `perf.measure` calls (see [Auto-span](#auto-span-measure-an-existing-spec-1-line-change)). |
| `import { … } from "lightbringer/analyze"` | the pure CDP-event analysis layer — builder functions + fragment types, **no Playwright / fs dependency** (below). |
| `npx lightbringer run <scenario.json \| spec.ts \| dir>` | the zero-install CLI (see [CLI](#cli-no-install-no-spec)). |

### `perf` — the measurement controller (fixture)

| method | what it does |
| --- | --- |
| `perf.measure(name, action, opts?)` | record one span covering `action` until the page settles; returns the action's result. `opts: { settle?: Settle; budget?: Budget }`. |
| `perf.measureRepeat(name, action, opts?)` | repeat `action` N times as `name#0..#N` for the leak trend. `opts: { times? = 3; settle?; budget? }`. |
| `perf.setVitalsBudget(budget)` | page-global web-vitals bounds: `{ LCP?; INP?; CLS?; TTFB?; FCP? }`. |
| `perf.begin(name, { budget? }) → handle` / `perf.end(handle, { settle? })` | the same span as `measure`, opened and closed separately — for a driver that owns the step loop (a crawler). The region may navigate or even close the page; `end()` still records the span. `settle: false` = you already waited: end now, `capped: false`. |

`Settle = (page) => Promise<void>` (default: two animation frames; capped by
`PERF_SETTLE_TIMEOUT`). `Budget` fields are listed under [Budgets](#budgets-ci-regression-gate).

### `lightbringer/core` (no test runner)

```ts
import { chromium } from "playwright";
import { startSession, logSummary } from "lightbringer/core";

const page = await (await chromium.launch()).newPage();
const session = await startSession(page, await page.context().newCDPSession(page), {
  settleTimeoutMs: 3000, // every knob is an argument; nothing is read from env
});
const step = await session.controller.begin("load /");
await page.goto("http://localhost:5173/");
await session.controller.end(step);
const { report } = await session.finish("home");
logSummary(report);
```

`SessionOptions`: `cpuRate`, `netProfile` (with an optional `packetLoss`),
`cache` (`"cold"` / `"disabled"`), `trace` + `tracePath`, `cssStats`,
`coverage`, `memGc`, `heapProfile`, `softNavigations`, `compositing`,
`settleTimeoutMs`, `settle`, `installCollector`,
`evaluateTimeoutMs`, `oopif` (count out-of-process iframes' network, default
`true`), `awaitPaint` (below, default `true`), `excludeCurrentDocument` (above,
default `false`). The fixture and CLI map the `PERF_*` env vars onto these
with `sessionOptionsFromEnv(env)` — the only place the environment is read.

**A paint drawn but not yet presented.** Chromium reports FCP, and an image's
LCP, only once the GPU process has presented the frame that drew it; the default
settle (two animation frames) does not wait for that, so under a presentation
stall the vitals were read with FCP missing or LCP on an earlier, smaller
candidate. `finish()` first checks for such a paint — visible contentful
content with no FCP yet, an FCP web-vitals has not delivered, or a visible image
larger than the LCP candidate that loaded after it — and waits for it, bounded:
5 frames at normal cadence, 8 in all, 1 s. Every span is closed by then, so no
span's window or `durationMs` moves; only the vitals the final drain copies
change. A page with nothing pending pays one quick in-page check. It is skipped
when the last span's settle capped, when a read already timed out (the page
cannot answer), and, for LCP, once the page received input (Chromium stops LCP
there). When something was pending, `report.paintWait` records the wait
(`outcome`: `reported`, `frames`, `timeout`, `hidden` or `error`; `pending`,
`stillPending`, `waitedMs`, `frames`), and `logSummary` prints a line when frames
stopped for longer than the wait (`FCP not presented within 1000 ms (frames
stopped)`). `awaitPaint: false` opts out, for a driver that waits itself;
`awaitPendingPaint(page, opts?)` is the same wait, exported for one. It only
waits for the document the page is on at `finish()`.

**Hung pages.** Every in-page read at session start, at a span boundary
(`begin` / `end` / `drain`) and in `finish()` is bounded by `evaluateTimeoutMs`
(default 5000 ms) and falls
back (no frames, node clock, no page extras) when the page cannot answer —
typically a navigation whose document request is never answered, which makes
Playwright hold every `page.evaluate` for minutes. After one read times out, the
rest return at once until that read settles, so a hung page costs one bounded
wait, not one per read. That holds when the page starts hanging after the last
span too: `finish()`'s paint check then goes unanswered for its 1 s cap, and the
reads after it wait only for the rest of `evaluateTimeoutMs`, not a whole one
more. `finish()`'s teardown (`Runtime.removeBinding`, removing the init script)
is not waited for on a page whose reads timed out, and otherwise waits at most
one more `evaluateTimeoutMs`.

**Statistics, gates and drilldown.** The logic behind `scripts/*.mjs` and
`lightbringer run --emit-budgets/--gate` is exported as pure functions, for a
driver that has its own run reports: `stat` / `median` / `percentile`
(median + p25..p75 band, `noisy` when the IQR exceeds 25% of a median above 5),
`aggregateRuns` (→ the `<slug>.median.json` shape), `checkMedianBudgets`, `gate`,
`spanMedians` + `emitBudgets` (max(ceil(median × 1.25), ceil(median + floor)), with
`DEFAULT_BUDGET_FLOORS` and `parseBudgetFloors` for `--floor` values), `regress` + `formatRegress`
(threshold 0.15 plus per-metric absolute floors), `analyseDrilldown` +
`formatDrilldown`, and `unionCoverage` + `formatCoverageUnion`.

**Init-script order / clock skew.** The collector captures the native
`performance.now` / `timeOrigin` when it is installed, so spans stay correct even
if later page JS patches the clock (e.g. a `clock-skew` fault). To guarantee it
runs first, install it at context level yourself and tell the session not to add
it again:

```ts
await context.addInitScript({ content: collectorInitScript() }); // before other init scripts
const session = await startSession(page, cdp, { installCollector: false });
```

Injecting it twice in one document is harmless (the second copy is a no-op). If
the collector finds `performance.now` already patched when it installs (wrong
order), the report sets `clockPatched: true` and the summary warns.

### App-code spans

`withSpan(name, fn, attrs?)` wraps a region of **your app** code (emits a
`performance.measure`, collected and nested by time containment).
`startSpan(name) → { end() }` is the manual start/stop form.

### CLI

`lightbringer run <scenario.json | spec.ts | dir> [flags]` — a `.json` file runs
the scenario DSL; anything else runs through `playwright test` with your config.

| flag | effect |
| --- | --- |
| `--repeat N` | run N times (→ `--repeat-each=N` in spec mode) |
| `--out DIR` | report output dir (default `perf-results`) |
| `--config FILE` | Playwright config to reuse (spec mode) |
| `--emit-budgets` | write `lightbringer.budgets.json` from the medians (×1.25 headroom, at least median + floor) |
| `--floor metric=n` | with `--emit-budgets`: that metric's absolute floor (repeatable; `=0` turns it off) |
| `--gate` | fail if a median exceeds the emitted budget |
| `--gpu` | hardware GL (real GPU / paint numbers) |
| `--cpu N` | throttle CPU N× |
| `--net slow-3g\|fast-3g\|4g` | network emulation |
| `--net-loss PERCENT` | drop that percent of packets, (0, 100] |
| `--cache cold\|warm\|disabled` | HTTP cache for each run; `warm` loads the scenario's `url` once before measuring (scenario only) |
| `--mem` / `--heap` / `--soft-nav` / `--compositing` / `--cov` / `--css` / `--trace` | enable the matching `PERF_*` analysis |
| `--headed` | show the browser |

### Env flags (test-fixture mode)

| var | effect |
| --- | --- |
| `PERF_TRACE=1` | save a Chrome trace; fills Paint/GPU and enables the drilldown |
| `PERF_GPU=1` | hardware GL (otherwise SwiftShader → fake GPU numbers) |
| `PERF_CPU=N` | throttle the CPU N× |
| `PERF_NET=slow-3g\|fast-3g\|4g` | network emulation |
| `PERF_NET_LOSS=PERCENT` | drop that percent of packets, (0, 100] |
| `PERF_CACHE=cold\|disabled` | clear the HTTP cache at session start, or skip it for every request |
| `PERF_MEM=1` | force GC at span boundaries (retained-only memory deltas) |
| `PERF_HEAP=1` | sampling heap profile: which functions allocated what was live at the end |
| `PERF_SOFTNAV=1` | per-route vitals of soft navigations (adds web-vitals' listeners to the page) |
| `PERF_COMPOSITING=1` | non-composited animations and the layer count with its compositing reasons |
| `PERF_CSS=1` | per-selector SelectorStats in the trace (implies a trace) |
| `PERF_COV=1` | record JS + CSS coverage across the scenario |
| `PERF_ASSERT=1` | inline budget gate — fail the test in teardown on a single run |
| `PERF_OUT_DIR=DIR` | report output dir (default `perf-results`) |
| `PERF_SETTLE_TIMEOUT=MS` | settle cap before a span is flagged `capped` (default 5000) |
| `PERF_PORT=N` | fixture dev-server port (default 5173) |
| `PERF_COLOR=0\|1` | force summary colour off / on (default: on when stdout is a TTY; also honours `NO_COLOR`) |

### Scripts (also installed as bins)

| bin (`scripts/*.mjs`) | purpose |
| --- | --- |
| `lightbringer-median` | median (p25..p75) across runs; **exits 1** on a budget violation |
| `lightbringer-regress` | baseline-vs-current diff; exits 1 on a regression past the threshold |
| `lightbringer-drilldown` | trace breakdown for one span (needs `PERF_TRACE=1`) |
| `lightbringer-coverage` | union coverage across the suite (dead-code / over-shipping) |

### `lightbringer/analyze` (framework-agnostic analysis)

The part that turns raw CDP / Performance events into a report is a pure layer
with no Playwright, network, or filesystem dependency. It's published as a
separate subpath so you can reuse the analysis against events you captured some
other way (puppeteer, `chrome-remote-interface`, a saved trace):

```ts
import {
  buildSpanNetwork, // CDP Network records → per-span waterfall / 3p / initiators
  buildGlobalNetwork,
  diffMetrics, // Performance.getMetrics delta → style/layout/script/nodes
  buildTraceRender, // trace Paint/GPUTask → paint count / gpu ms
  buildSpanCpu, // long task / LoAF → blocking ms, LoAF script attribution
  diffMemory,
  buildTrends, // repeated-step memory series → leak verdict
  buildCoverage, // V8/CSS coverage entries → used % per chunk (innermost-range)
  buildSpanInteraction, // Event Timing (+ optional LoAF frames → scripts / breakdown) → per-step INP (input / processing / present)
  attributeInteraction, // LoAF frames → the scripts and time split behind that interaction
  buildSpanFrames, // rAF timestamps → dropped frames / fps
  registrableDomain,
  isThirdParty,
} from "lightbringer/analyze";

// e.g. classify a captured request, or score a series you collected yourself
isThirdParty("https://cdn.other.com/a.js", "example.com"); // true
buildTrends(spans).find((t) => t.metric === "jsHeapUsedMB")?.leak;
```

Every function is a deterministic input→output transform (the per-domain report
fragment types — `SpanNetwork`, `SpanCpu`, `SpanRender`, `SpanMemory`,
`SpanInteraction`, `SpanFrames`, `Coverage`, `MemoryTrend` — live here too), unit
tested in isolation. `lightbringer`'s own collector is just the capture +
report-assembly driver on top of this layer.

## Accuracy

Measured against a known busy-loop in a page-owned click handler (see
`examples/accuracy.spec.ts`):

| metric | accuracy |
| --- | --- |
| `render.scriptMs` (CDP ScriptDuration) | ±1ms — the most reliable CPU number |
| `cpu.blockingMs` (Long Tasks API) | exact when it fires, but lossy (see below) |
| `durationMs` | ground truth + ~15–30ms harness overhead (CDP round-trips + settle) |
| tracing observer effect | negligible on `scriptMs` |

Things that bite, learned from the accuracy probe:

- **Work injected via `page.evaluate` is invisible** to the Long Tasks API and to
  ScriptDuration (only `durationMs` sees it). Drive the work from the page's own
  scripts/events, not from `evaluate`, or you will measure nothing.
- **`page.setContent` does not run init scripts** in this setup, so the in-page
  collector never initializes and vitals / cpu / render silently vanish (only
  `scriptMs` survives via CDP). Always reach the page with `page.goto` (a
  `data:text/html,...` URL works). The harness warns (`collectorMissing`) when it
  detects this. The same warning comes from a document loaded after the page's
  last session finished (see [What it measures](#what-it-measures)): start the
  session before the `goto`.
- **PerformanceObserver callbacks are async**, so a long task at the very end of a
  span would be missed; the collector drains `takeRecords()` (`flush`) before
  reading, which fixes per-span attribution retroactively.

## Caveats

- **Default headless Chromium uses SwiftShader (software GL).** WebGL / ReadPixels
  / `gpuMs` and the `cpu.block` of GPU-heavy steps balloon far beyond real
  hardware and can mask real JS cost. Measure with **`PERF_GPU=1`** to use
  hardware GL (ANGLE Metal on macOS). Verify via the WebGL renderer string; on
  CI without a real GPU it stays SwiftShader, so don't trust map/canvas GPU/CPU
  numbers there.
- **Dev servers differ from production.** A dev server that serves unbundled ES
  modules inflates request counts and transfer size. Measure a production build
  for network/bundle decisions. Runtime responsiveness (INP) is build-independent.
- **`cpu.block` is the sum of long tasks.** Very short synchronous work, or work
  that doesn't cross a task boundary, may not register as a long task (it shows
  in LoAF instead). Use the trace for fine-grained attribution.
- **`logSummary` warns automatically** when the WebGL renderer is SwiftShader
  (software GL → fake GPU numbers) or when uncaught page errors occurred during
  the run (a broken / stale build makes the measurement invalid). The report
  carries `glRenderer` and `pageErrors`.
- The drilldown's **self** time comes from the V8 CPU profiler (sampling), so it
  is approximate at very short durations; the **total** view and event-name view
  complement it.
- **`(net-saturated: busyMs ≈ window)`** is shown when the network is busy for
  ~the whole span (continuous loading: ads, polling, long-polling). There, `busyMs`
  and `durationMs` reflect the wait window you chose, not a discrete load cost —
  read the discrete metrics (`cpu.block` / `script` / recalc counts / vitals) and
  `waves` / `requestCount` instead.
- **Heavy traces stream to disk.** A busy page emits tens-to-hundreds of MB of
  trace events; the collector streams them straight to `<slug>.trace.json` and
  keeps only Paint/GPUTask in memory, so the fixture doesn't buffer + stringify
  the whole trace (which would OOM). The `drilldown` script, however, loads the
  full trace file (`JSON.parse`) — fine for normal traces, but a multi-GB trace
  will strain it. `examples/stress.spec.ts` is the regression fixture for this.
- **Per-span request detail is capped at the 20 slowest.** `requestCount`,
  `encodedKB`, `busyMs`, `waves`, and `thirdParty` are computed over *all* the
  span's requests; only the per-request `requests[]` list is truncated, so a
  request-heavy page doesn't bloat every report.
- **`connectionQueued` estimates pool occupancy.** Per-request
  `timing.queueMs` includes everything before CDP's `requestTime` (a
  `page.route` hold, for one); the finding starts at `requestTime`. Other
  requests without CDP timing count from their request start until they end,
  though they take no connection, so hung requests (chaosbringer's `hang`
  fault), route-fulfilled responses, and requests cancelled before a response
  can inflate the count. Read `connectionQueued` from a run without hung or
  route-fulfilled requests, or navigations that cancel in-flight requests, on
  that origin. Chromium
  also keeps separate connection pools for credentialed and uncredentialed requests and
  per network isolation key (e.g. a cross-site iframe), while the finding counts
  every request to the origin, so it can over-count the requests competing for
  one pool.
- **First/third-party split is by registrable domain** (eTLD+1) using a compact
  built-in suffix set, not the full Public Suffix List. It's correct for common
  hosts (subdomains of your site count as first-party; `*.co.uk` etc. handled),
  but exotic public suffixes may misclassify. The page's own domain (from
  `page.url()`) is the first-party anchor; `data:` / `blob:` count as first-party.
  Third-party **CPU** requires `PERF_TRACE=1` (the CPU profiler carries script URLs).
- **Memory deltas need a GC to be trustworthy.** Without `PERF_MEM=1` a span's
  `jsHeapDeltaMB` includes the step's own not-yet-collected garbage, so a fixed
  (non-leaking) step looks the same as a leaking one. `PERF_MEM=1` forces
  `HeapProfiler.collectGarbage` at both span boundaries so the delta is
  retained-only — but the GC adds wall time to the span, so it's opt-in and you
  shouldn't read `durationMs` from a `PERF_MEM` run. Even then, on-heap objects can
  survive a single step's GC, so `jsHeapDeltaMB` is directional; the **counts**
  (`listenersDelta`, ArrayBuffer count, document delta) are the reliable per-run
  leak signals. `JSHeapUsedSize` excludes off-heap buffer bytes (typed arrays /
  wasm / GPU staging), which is why a leaked 8 MB `Float64Array` shows only as the
  ArrayBuffer count going up, not as heap MB.
- **Out-of-process iframes: network only.** Under site isolation a cross-site
  iframe is its own CDP target. `startSession` auto-attaches to those targets
  from the page's session (`Target.setAutoAttach`, `waitForDebuggerOnStart`,
  non-flattened so it works through Playwright's public `CDPSession`; nested
  iframes through their parent's target) and enables `Network` before each one
  runs, so their requests count under the same span rule, the iframe
  document's bytes included (they arrive on the iframe's target). `cpuRate`,
  `netProfile` and a disabled `cache` are applied to them too. Their long tasks, LoAF, render metrics,
  web-vitals, memory, coverage and trace are **not** collected: those are read
  from the page's own target and document only. Workers are not counted in any
  mode (a dedicated worker's requests are on its own target, which was not
  reliable to read under site isolation). `finish()` turns auto-attach off
  again; `oopif: false` skips all of it.
- **Request initiators are best-effort.** They come from CDP
  `Network.requestWillBeSent.initiator`: a `script` initiator carries a JS call
  stack (lightbringer keeps the topmost frame with a URL), a `parser` initiator
  points at the referencing document, and `preload` / `other` carry no frame. A
  fetch deep inside a bundled/minified vendor chunk attributes to that chunk's
  url:line, not your source, unless source maps are applied downstream.
- **Media analysis caveats.** Image over-fetch uses intrinsic vs rendered pixels,
  so it works for any `<img>`, but `data:` URLs and cross-origin images without
  `Timing-Allow-Origin` report 0 KB (they're not in Resource Timing) — the over-fetch
  ratio is still correct, only the byte figure is missing. The uncompressed-resource
  check depends on the serving layer: `vite preview` may not gzip, so it can flag
  chunks a real CDN would compress — confirm against production hosting.
- **Per-span interaction** uses Event Timing with a 16 ms `durationThreshold`, so
  sub-16 ms (already-responsive) interactions don't appear — absence is good news.
  The exception is a click that **navigates**: the entry is reported after the
  paint that ends the interaction, and the navigation usually unloads the
  document first, so a link click almost never has `interaction` however slow
  it was (0 of 19 link clicks in one probe, against 20 of 20 same-page button
  clicks). An `interactionMs` budget skips such a step; budget it on
  `blockingMs` / `durationMs`.
- **Frames** come from a rAF probe, so dropped frames are measured against a 60 Hz
  budget (16.7 ms) even though headless Chromium runs unthrottled (~120 fps) — a
  smooth span simply reports no hitch. The probe pushes one timestamp per frame
  (negligible), and the summary only prints the line when there's a real hitch.
- **Cache hits** are detected within the run (memory/disk/SW); a true reload-diff
  ("what's re-fetched on a second visit") means navigating twice in the scenario.
- **Render-blocking** counts `<head>` stylesheets and classic (non-async/defer,
  non-module) `<script src>`; a single app CSS bundle showing as 1 blocking sheet
  is normal — the signal is unexpected extra blocking resources.
- **`PERF_PORT` overrides the fixture dev-server port** (default 5173). Set it to a
  free port when another Vite project is already on 5173 — otherwise Playwright
  reuses that server and silently measures the wrong app.

## Bench fixtures

`fixtures/app` is a tiny React app (served by Vite) with deliberate, fixable
bottlenecks, grouped by the two halves of the responsibility — **initialization**
and **between steps**. Each spec in `examples/` measures one and doubles as a
regression fixture for the tool. `?fixed` (or `BENCH_FIXED=1`) toggles the fix.

**Initialization** (the `initial-load` span):

| scenario | bottleneck | metric | slow → fixed | fix |
| --- | --- | --- | --- | --- |
| init-eager | expensive work at boot that the first view doesn't need | `render.scriptMs` | 1038 → 21 ms | don't compute at init (lazy / on demand) |
| init-waterfall | boot fetches awaited one-by-one (fetch-on-render) | `network.busyMs` | 475 → 169 ms | parallelize the boot fetches |
| init-reflow | a mount layout effect forces a reflow per element | `render.layoutCount` | 2002 / 402 ms → 3 / 5 ms | batch reads then writes |
| cls | a banner inserted after load pushes content down | `vitals.CLS` | 0.4 (poor) → 0 | reserve the space up front |

**Between steps** (per interaction):

| scenario | bottleneck | metric | slow → fixed | fix |
| --- | --- | --- | --- | --- |
| rerender | unrelated heavy list re-renders on click | `render.scriptMs` | 129 → 1.8 ms | `React.memo` |
| reflow | write-then-read geometry in a loop (forced sync layout) | `render.layoutCount` / `layoutMs` | 2000 / 335 ms → 1 / 1.6 ms | batch reads then writes |
| input | heavy sync work per keystroke | `vitals.INP` | 64 → 8 ms | `useDeferredValue` |
| network | four independent requests awaited one-by-one | `network.waves` / `busyMs` | 4 waves / 808 ms → 1 / 203 ms | `Promise.all` |
| nplus1 | list, then one request per item | `network.requestCount` / `waves` | 6 / 6 → 2 / 2 | batch endpoint |
| chain | each request depends on the previous result | `network.waves` | 4 waves / 608 ms → 1 / 156 ms | combined endpoint |
| huge-dom | rendering 30k list items | `render.nodes` | ~120k nodes / layout 100 ms → ~400 / fast | windowing / pagination |
| paint | animating box-shadow every frame (no layout) | `render.paintCount` (PERF_TRACE) | 196 paints → 4 | animate `transform` (compositor-only) |
| thirdparty | analytics / ad / tag-manager scripts from another origin | `network.thirdParty` (KB / reqs / CPU) | 4 reqs / 265 KB / 70 ms CPU → 0 | drop / defer / self-host the script |
| leak | each click retains objects / buffers / listeners forever | `memory.listenersDelta` / `arrayBuffers` (PERF_MEM) | +19 listeners / +30 buffers → ~0 | drop refs, unbind listeners |
| leak-trend | the same leak, repeated 6× via `measureRepeat` | `report.trends` (PERF_MEM) | heap +9.2 MB/step monotonic → flat | drop refs, unbind listeners |
| selector-cost | big DOM × many matching complex selectors; toggle restyles all | `render.recalcStyleMs` (+ `PERF_CSS` drilldown) | ~22 → 0.5 ms | fewer / flatter / scoped selectors |
| image | a 1600×1600 image rendered in an 80×80 box | `report.media.oversized` | 400× over-fetch → 1× | serve at display size (or 2× DPR) |

`stress` is different: it doesn't measure an app bottleneck, it stresses
lightbringer's own data handling — 600 concurrent requests + a 150k-mark trace
(~50 MB / ~200k events). It verifies the collector survives a `dataCollected`
batch larger than the spread-call argument limit and streams the trace to disk
instead of OOMing. Run it with `PERF_TRACE=1`.

### Production fixture (build-dependent metrics)

Some axes only produce real numbers against a **production build** — a dev server
ships unbundled modules (no chunks), injects CSS via JS (no render-blocking
`<link>`), and the bench fixtures use `data:` images (0 bytes). `fixtures/bundle`
is a separate Vite project, built and served (`vp build` + `vp preview`) by
`playwright.bundle.config.ts`, that makes them concrete:

```sh
PERF_COV=1 pnpm test:bundle      # build → preview → measure with coverage
pnpm coverage                    # union the per-scenario coverage
```

It surfaces, with real numbers:

- **chunk coverage** — `vendor-react` ~23% used (a big framework chunk the app
  barely exercises), and a `features` chunk imported as a namespace and dispatched
  dynamically, so it's shipped whole but ~25% used (the over-shipping pathology).
- **render-blocking** — the extracted `<link rel=stylesheet>` (1 css).
- **media over-fetch with real bytes** — a generated 1600×1200 PNG shown at
  128×96 (≈150× over-fetch, ~46 KB), not a 0-byte `data:` URL.
- **CSS coverage** — `style.css` has matching and non-matching rules, so CSS lands
  ~25% used.

The PNG is generated (`pnpm bundle:gen`, gitignored) so no binary is committed.

Notes worth internalizing:

- `reflow` / `init-reflow`: `scriptMs` is only ~5–8 ms, so a CPU-only view misses
  them — the layout breakdown is what surfaces the cost.
- the network trio is the waterfall fix taxonomy with zero CPU: **parallelize**
  independent requests, **batch** an N+1, **combine** a dependent chain.
- `init-eager`: deferring the work to idle would **not** help — that reschedules it
  without reducing the resource used at init; the fix is to not do it at init.
- the `rerender` drilldown's self time points straight at the app's own
  `expensiveValue` (with file:line), not a library.

```sh
npx playwright test reflow.spec.ts                 # slow
BENCH_FIXED=1 npx playwright test reflow.spec.ts    # fixed
```

## License

MIT
