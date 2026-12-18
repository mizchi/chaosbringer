# Scanning a site you don't know: `chaosbringer scan`

You have a URL and no test suite, no list of the site's API, and no idea
where it is slow. `chaosbringer scan` sweeps it in one command. It crawls
the site, breaks the site's own API calls, and turns what it measured into
a ranked list of findings. Each finding says where it was seen, what was
measured, and what usually causes it.

```bash
chaosbringer scan --url https://staging.example.com --max-pages 30 \
  --exclude "/logout" --exclude "/account/delete" --ignore-analytics
# → chaosbringer-scan/scan-report.md   (read this)
#   chaosbringer-scan/scan-report.json (the same, for tools)
```

> Only scan sites you own or may test. The crawler clicks, types and submits
> forms, and the chaos crawls send each API request just as the page would.
> Keep destructive URLs out with `--exclude`, and point it at staging rather
> than production. An excluded URL is neither visited nor clicked: a link
> straight to it is not a click target, and a click or a page that redirects
> onto it is backed out of (`excludedTo` on the step or the page).

## What it runs

1. **Clean crawl.** A seeded crawl with per-step perf measurement on (every
   page load and every action is a lightbringer span), plus JS/CSS
   coverage. From this crawl come the **bugs**: pages that fail or answer
   4xx/5xx, uncaught exceptions, unhandled rejections and console errors.
   The **slow spots** come from it too: Web Vitals, main-thread blocking,
   slow interactions, forced layouts, style recalculation, DOM size,
   request fan-out, waterfalls and the chains that would shorten them
   ([Request chains](#request-chains)), heavy pages, images and compression, memory
   that climbs, unused JS, and how the network delivered each response
   ([Network advice](#network-advice)). It settles adaptively, so a page
   that never goes quiet (polling, a rAF loop, long tasks less than 100 ms
   apart) is counted rather than timing out. A load that only long tasks keep busy
   (nothing in flight, a long task in every quiet window) gives up after
   5 s of that and is counted as never idle; time spent waiting on a
   request does not count towards the 5 s, and a load still waiting on one
   waits up to the crawl `timeout` (30 s by default). A load that only
   request churn keeps busy (polling, back-to-back long-polls, a beacon or
   retry loop, a chain of dependent requests that keeps going: requests
   that keep finishing, none open for over 2.5 s) gives up after 5 s the
   same way, once every request open at that moment has ended and another
   has started; a chain that stops instead, its last request ending after
   the 5 s with nothing following, still settles uncapped. A request open
   longer, such as a hung one, a long-poll held open over 2.5 s or a request
   the `hang` crawl parks, still holds the load up to the `timeout`. See
   [Settling between steps](./perf.md#settling-between-steps---settle).
   A poll's requests are graded as `never-idle`, not as the steps they
   land in. An endpoint (query strings ignored) is polled when, within
   5 s of the step, at least 3 of its fetch / XHR / beacon / EventSource
   requests each follow the one before inside one step, as a timer, a
   retry or a long-poll reconnect does, and not as a chain that fetches
   the next page as soon as the last one answered, as batches of more
   than 4 requests fired one after another, or as a few URLs each fetched
   twice at once. A fetch that each of
   the crawler's clicks runs again repeats only across steps, so it is
   not a poll. `chatty-action` leaves out the requests to an endpoint the
   page was already polling when the step began (3 or more of the poll's
   requests in the 5 s before), up to the poll's rate, so a step that
   fires the polled endpoint faster than the poll keeps the excess as its
   own. `request-waterfall` and `duplicate-request` leave out the
   requests to an endpoint polled around the step. A click that starts a
   poll still counts it, and a click that fires 40 requests, or a 6-step
   chain, on a page that polls is graded as on one that does not.

   > **Behaviour change:** on a page that polls, every action used to be a
   > `chatty-action` (medium at a 100 ms poll, high at 50 ms), every load a
   > high `request-waterfall` (50 to 100 waves, one per poll), and a
   > fixed-URL poll a high `duplicate-request` on each step. They now go
   > away (a poll that keeps the page from going quiet is its `never-idle`
   > finding); a genuinely chatty action or a deep chain on such a page
   > reads its own count, and the evidence adds how many requests went to
   > the poll. A click that starts the polling is
   > still a `chatty-action`. CPU, render and frame rules (`span-script`,
   > `span-layout`, `span-blocking`, `dropped-frames`) still count the work
   > a poll's handler does in a capped window. Pages that do not poll are
   > graded as before, except that 4 or more back-to-back requests to one
   > fetch endpoint inside one step (same URL, 30 ms or more apart, or
   > each held 1 s or more) read as a poll: they are not a
   > `duplicate-request` or waterfall waves, and a later step's requests
   > to that endpoint, up to the loop's rate, are not its `chatty-action`.
2. **Endpoint discovery.** Every same-site `fetch` / XHR request the clean
   crawl saw is folded into an endpoint (`/api/items/42` →
   `/api/items/:id`). Third-party requests are left out: whether a
   failing analytics tag breaks the page is a different question.
3. **Chaos crawls**, one per fault, with the same seed so they take the same
   paths. In each one, **every** request to those endpoints fails in a
   single way:
   - `500`: HTTP 500 with a JSON error body,
   - `abort`: a network-level failure,
   - `hang`: no response, then failed after `--hang-ms` (default 8000).

   It fails every request, not a random share, because a small site may
   call an endpoint once per crawl. A 15% roll would usually miss it and
   report that nothing was found.
4. **Analysis.** A pure function (`analyzeScan`) compares the reports and
   ranks the findings: high, then medium, then low.

The chaos crawls produce the **resilience** findings: what goes wrong only
when an API call fails.

| rule | what it means |
|---|---|
| `fault-new-error` | An exception, rejection or console error that never happened in the clean crawl, or, with `--invariants`, a data-safety violation (`undefined` on screen, a blank page) that only the fault produced. The browser's own "Failed to load resource" line (and network error) for a request the fault answered is not counted: the crawl tags it as the fault's echo (`PageError.causedByFault`) and clusters it nowhere. A real error status from another endpoint that only failed under the fault is counted. The code assumes the request succeeds. |
| `fault-page-broken` | A page that loaded clean and fails or times out when its API call fails. |
| `no-request-timeout` | A step that was still waiting when the hung request was finally failed, while the same step was fast in the clean crawl. The request has no client deadline. |

## Data-safety checks

Some damage throws nothing, so no error finding reports it: a total shown
as `NaN`, a reflected payload that ran, a polluted `Object.prototype`.
`--invariants <names>` runs the
[data-safety presets](data-safety.md) on every page of every crawl, and
`--data-safety` is `--invariants data-safety` (`xss-marker`,
`injected-markup`, `prototype-pollution`, `rendered-garbage`,
`no-offsite-redirect`; `not-blank` is separate, since a canvas or image-only
page is blank by design):

```bash
chaosbringer scan --url http://localhost:3000 --data-safety --fail-on high
chaosbringer scan --url 'http://localhost:3000/search?q=…' --invariants data-safety,not-blank
```

Each violation is an `invariant-violation` finding in the `bug` category,
its title naming the preset (`Invariant violated: [data.xss-marker] …`):
`high` for `xss-marker`, `injected-markup` and `prototype-pollution`,
`medium` for `rendered-garbage` and `not-blank`. `no-offsite-redirect` is
the exception: scan reports a redirect as its own `open-redirect` finding
(below) with or without the check, and leaves out the check's violation,
which would be the same finding twice. Scan delivers no bad data itself;
from the shell, a query on `--url` is how hostile data reaches the page. The
presets run with their defaults; set their options through
`runScan({ crawler: { invariants } })`.

> **Behaviour change:** this applies to data-safety presets passed through
> `runScan({ crawler: { invariants } })` as well, which reached the scan
> before the flag did. Their violations used to be `medium`
> `invariant-violation` findings, below `--fail-on high`; the three hostile-data
> ones are now `high`. One seen only in a chaos crawl used to be dropped and is
> now a `medium` `fault-new-error` finding. Code that gates on the findings'
> severity and passed can fail, and `analyzeScan` re-grades an old report the
> same way.

## Open redirects

Scan raises `open-redirect`, in the `security` category, for a page that
sent the browser to another origin on its own (a script, a meta refresh, a
3xx, or a click that followed the page's own `?next=`), from the off-site
navigations its crawls recorded (`pages[].offsiteNavigations`; a click to a
URL the page wrote and an iframe are not redirects):

| severity | when |
|---|---|
| `high` | the target was in the page's own URL, in a query parameter or the fragment (written or URL-decoded): an open redirect, where whoever writes the link picks the site the user lands on |
| `low` | it was not: often meant (a `/chat` that sends users to a chat service, a login that goes to an SSO), worth a look |

Each lists the pages and `<page> -> <target> (<trigger>; target from the
"next" query parameter)` lines, in the terminal summary, the Markdown and
`scan-report.json`, and `--fail-on high` (or `medium`, `low`) gates on it.
It is passive: scan judges the URLs its crawls visited, and probes no
redirect parameter itself, so a `?next=` the site never links to with an
off-site value is found only when `--url` carries one
(`--url 'http://localhost:3000/login?next=https%3A%2F%2Fevil.invalid%2F'`).

`--offsite-redirect-allow <origins>` (`ScanOptions.offsiteRedirectAllow`;
comma-separated, repeatable, scheme and host only) names the origins a page
may redirect to, such as an SSO provider: their redirects raise no
finding, and the `no-offsite-redirect` check lets them through. Unlike the
crawl's, scan takes it with or without the check. A
`noOffsiteRedirect({ allow })` in `runScan({ crawler: { invariants } })` is
read the same way.

> **Behaviour change:** a page that 302s to another origin whose host is
> down used to be a `high` `page-load-failed` finding (the crawl failed
> the on-site URL with `ERR_CONNECTION_REFUSED`). It is now that off-site
> redirect, an `open-redirect` finding, `low` unless the target was in the
> page's URL, so `--fail-on high` (or `medium`) no longer fails on it.

## Network advice

The clean crawl records what Chromium reports over CDP about each response
it fetched: the connection it came over (protocol, reused or new, DNS / TCP
/ TLS time), how long the server took to send the first byte, the
`Cache-Control`, `Expires`, `ETag` / `Last-Modified` and
`Content-Encoding` headers, and the redirect hops before the final URL.
lightbringer turns these into advice (`networkAudit` in each page's
sidecar report, `perfPage.network.advice` in the crawl report), and scan
reports each kind as a finding located by origin:

| rule | raised for | suggests |
|---|---|---|
| `missing-preconnect` | another origin whose first connection took 100 ms or more | `<link rel="preconnect">` for origins the first view needs |
| `http1-origin` | requests that queued behind HTTP/1.x's six connections per host (lightbringer's `connectionQueued` finding) | HTTP/2 or HTTP/3 |
| `lcp-low-priority` | the LCP image requested below High priority (lightbringer's `lcpLowPriority` finding) | `fetchpriority="high"`, no `loading="lazy"` |
| `weak-cache-policy` | scripts, stylesheets, fonts and images sent with no lifetime, under an hour, `no-cache` or `no-store` | a hashed file name and `max-age=31536000, immutable` |
| `uncompressed-response` | text responses of 2 KB or more without `Content-Encoding` | brotli or gzip on the server or CDN |
| `redirect-hop` | requests the server redirected (the browser's own HSTS upgrade does not count) | linking to the final URL |
| `slow-server-response` | responses whose first byte took 500 ms or more after the request was sent | caching at the edge, a faster query, flushing the head early |

An origin is counted once however many pages raised it, by its worst page.
Each evidence line gives the measured cost the fix would remove: the
connection setup, the queueing, the redirect time or the server wait, in
ms; for `weak-cache-policy` and `uncompressed-response`, the bytes. The
cost is what this crawl measured from this machine: a preconnect or a
server wait reads larger from far away, and a dev server on localhost sends
`no-cache` and no compression by design.

## Request chains

Each step's requests also become a dependency graph in lightbringer
(`network.waterfall`, see its README's
[Request chains](../../packages/lightbringer/README.md#request-chains-networkwaterfall)):
which request each one waited for, the chain the step's last request
finished at the end of, and what would shorten that chain. scan reports the
change that saves the most on each step as `shortenable-chain`, warn from
100 ms, high from 300 ms:

| advice | the chain | suggests |
|---|---|---|
| `parallelize` | one script awaits a response before each next request, and no later URL carries a value from an earlier answer | send them together (`Promise.all`) |
| `serial-chain` | the same, but a later URL carries a value only an earlier answer had (`dependent`), or the answers were not read | one server endpoint that walks the chain |
| `batch` | one response, then several requests from one line (a list, then its items) | fetch the items with the list |
| `preload` | files found only once another file arrived (`@import`, a font in a stylesheet, a module import, a fetch in a script loaded late) | name them in the HTML (`preload`, `modulepreload`) |
| `start-with-import` | in a step, a request sent only once a script the step loaded arrived | start it beside the `import()` |

The evidence line gives the advice, the code to change (`function  file:line`)
and how much sooner the step's requests would have finished: the crawl's
requests replayed with that chain changed, each keeping its measured
duration. That leaves connection queueing out, so the saving reads low on
an HTTP/1.1 origin that queued them.

## Reading the report

`scan-report.md` opens with a table. Each finding also gets its own
section, for example:

```
### 🔴 Steps that block the main thread
`span-blocking` · perf · high · seen 3×
- /search :: click button:has-text("Filter"): 412ms blocking over 3 long task(s), longest 260ms
- / :: load: 180ms blocking over 2 long task(s), longest 121ms
…
Catalog patterns with this signal: long-task-click, eager-heavy-bundle, no-yield-before-work, …
```

- **`where`** is a page URL, or, for a step, its perfKey
  (`<urlPattern> :: <kind>`, see [perf.md](perf.md#perfkey-the-key-that-survives-a-rerun)).
  The key is stable across runs, so you can re-measure the same step. The
  table shows the first place and `(+N)` for the other places
  (`ScanFinding.places`); `seen` counts the times, which for an error
  finding are its errors: four throws on one page are `/multi` seen 4.
- **Evidence** lists at most five pages, steps or files, and `… and N more`
  counts the rest. A `console-error` for "Failed to load resource" lists the
  files that failed (`resource: <url>`), since the browser's message names
  none. A page that itself answered 4xx or 5xx is left to `broken-link` /
  `http-5xx`.
- **Catalog patterns** link to entries of the
  [perf-patterns catalog](../../examples/perf-patterns/README.md). Each
  entry is a tiny page with the anti-pattern, its fix, and the same
  signal. They are candidate causes, not a diagnosis: open the one whose
  description fits what the page does.
- **Thresholds** live in `SCAN_THRESHOLDS`. For vitals they are Web Vitals'
  own good and poor bounds. Elsewhere they are rules of thumb: 50 ms of
  blocking in one step, 30 layouts, 1500 DOM nodes, and so on. The report
  measures one crawl on this machine. Re-run with the printed `--seed` to
  see which findings are stable.

## Going further from a finding

- **Rerun a resilience finding.** Each chaos crawl's report
  (`chaos-<fault>-report.json`) has as its `reproCommand` the scan that
  reruns it, also listed under "Files" in `scan-report.md`:
  `chaosbringer scan --url … --seed 7 --faults 500` plus the other flags
  that shaped it. It reruns the clean crawl, which finds the endpoints, then
  that one fault's crawl. A plain `chaosbringer` crawl has no flag for the
  fault, so it would rerun clean and pass. What a `runScan` call set that no
  scan flag carries, from the fault layers and invariants to
  `crawler.spaPatterns`, a HAR replay or `perf.memory`, is named in a
  trailing `# + …` comment instead.
- **See why a step is slow.** Re-run the clean crawl's `reproCommand` with
  `--perf-trace`, then run `chaosbringer perf drilldown <report> "<perfKey>"`.
- **Turn a resilience finding into a test.** Write the fault the scan used
  as a `faults.status(500, { urlPattern })` rule with an invariant that
  checks the error state, as described in the
  [skill](../../.claude/skills/chaosbringer/SKILL.md). Or use a
  deterministic `schedule` to fail the first call and let the retry
  through.
- **Guard against regressions.** Scan before and after a change, then run
  `chaosbringer perf regress <before>/clean-report.json --current <after>/clean-report.json`.
- **Gate CI.** `--fail-on high` exits 1 when a high finding exists. A
  mistyped flag or a bad value exits 2 before anything runs, with one
  `chaosbringer scan: …` line, so a gate does not read it as a finding:
  also an `--exclude` that is not a regex, an unknown `--device`, a
  `--storage-state` file that is not there or not storageState JSON, an
  `--invariants` name it does not know, and `--axe` (or `--invariants axe`)
  without axe-core installed. These used to start the clean crawl
  and end in `scan failed: …` and exit 1, the code `--fail-on` uses. A
  `--sitemap` path that is not there, which the scan used to skip without
  a word, exits 2 too. So
  does a `--url` nothing answers on (the server is not running, the name
  does not resolve): `chaosbringer scan: could not reach <url>: is the
  server running? (net::ERR_CONNECTION_REFUSED at <url>)` and exit 2, after
  the clean crawl.

## Options

| flag | default | |
|---|---|---|
| `--max-pages` / `--max-actions` | 20 / 5 | per crawl |
| `--faults` | `500,abort,hang` | which chaos crawls to run |
| `--no-chaos` | | the clean crawl only |
| `--hang-ms` | 8000 | how long a hung request is held |
| `--seed` | random | printed, so the run can be repeated |
| `--axe` | off | axe-core on every page (needs `axe-core`: exit 2 without it) |
| `--invariants <list>` / `--data-safety` | off | the [data-safety checks](#data-safety-checks) on every page, by name: `data-safety`, `xss-marker`, `injected-markup`, `prototype-pollution`, `rendered-garbage`, `no-offsite-redirect`, `not-blank`, `axe` (= `--axe`); comma-separated, repeatable |
| `--aria-targets` | off | also act on controls only the accessibility snapshot sees, such as a `<div onclick>` with a pointer cursor |
| `--bind` / `--bind-title` | off | serve each crawl's browser to other Playwright clients: `npx playwright cli attach <title>`, or `npx playwright mcp --endpoint` |
| `--no-coverage` | | skip coverage (and the unused-JS finding) |
| `--storage-state` | | a Playwright storageState, for a logged-in scan (read before the first crawl; exit 2 if missing or not JSON) |
| `--sitemap` | | also start from the URLs of a sitemap.xml (a path is checked before the first crawl, exit 2 if missing; a URL is fetched best-effort) |
| `--network slow-3g\|fast-3g` / `--device "<name>"` | | throttle / emulate; a site on localhost is too fast to cross the Web Vitals bounds otherwise |
| `--exclude`, `--ignore-error`, `--ignore-analytics`, `--ignore-preset` | | as for the crawl |
| `--fail-on high\|medium\|low` | | exit 1 at or above that severity |

Programmatically, `runScan(options)` returns
`{ analysis, baseline, chaos, endpoints, files }`, and `analyzeScan(clean,
chaosRuns)` runs only the analysis on reports you already have:

```ts
import { runScan } from "chaosbringer";

const { analysis } = await runScan({ url: "http://localhost:3000", maxPages: 10 });
const high = analysis.findings.filter((f) => f.severity === "high");
```

## How well it finds known problems

The catalog doubles as a benchmark. `pnpm scan-check` in
`examples/perf-patterns` scans each pattern's slow and fixed variants. It
records whether the slow one is flagged with its own pattern, and whether
the fix makes that finding go away. The latest result is in that
[README](../../examples/perf-patterns/README.md#what-chaosbringer-scan-finds-without-being-told).

## Scanning from behind a proxy

Some failures come from the machine running the scan, not from the site.
The report leaves them out of the findings and lists them once, under
"Not counted":

- `net::ERR_TUNNEL_CONNECTION_FAILED` / `ERR_PROXY_CONNECTION_FAILED`: a
  corporate or sandbox proxy refused the host (often analytics and ad
  domains).
- `net::ERR_BLOCKED_BY_CLIENT`: the crawler's own external-navigation
  guard, which also stops cross-origin iframe documents such as video
  embeds.
- `net::ERR_ABORTED`: a request cancelled in flight, mostly beacons and
  prefetches cut off when the crawl navigated on.
- `net::ERR_CERT_AUTHORITY_INVALID`: the scanning browser does not trust the
  issuer of a subresource's certificate, usually a proxy's. A page whose own
  certificate is bad still fails to load, and that is still reported.
- "no supported source" media errors: Playwright's Chromium ships without
  the H.264 / AAC codecs that Chrome has.
- `net::ERR_BLOCKED_BY_ORB` on a file that serves fine: Chromium's
  opaque-response blocking now and then stops a cross-origin image or script
  while the page's requests are intercepted, as the crawler's are. After the
  crawls the scan fetches each blocked URL once; one that answers 2xx as an
  image, media, font, script or stylesheet goes here. One that does not (a
  403 with an XML body) stays a finding.
- `net::ERR_BLOCKED_BY_RESPONSE.NotSameOrigin` on a file that serves fine: a
  server that answers the scanning browser's `HeadlessChrome` user agent with
  a bot block carrying `Cross-Origin-Resource-Policy: same-origin` (eslint.org's
  ad server does). Fetched directly, it answers 2xx without that header, so it
  goes here, with the console's "Failed to load resource" echo. A file that
  sends the header to everyone stays a finding.
  Both probes fetch one URL per path, and its answer stands for every query
  string of that path.

An exception such as "Failed to fetch" on a page where one of these broke a
request stays in the findings, but its evidence says it may be the knock-on
effect. Paths a CDN or host injects (`/cdn-cgi/`, `/_vercel/`,
`/.well-known/`) are not treated as the site's API, and neither are the site's
own page URLs: a framework that fetches a route's data from the route's URL
(Next.js App Router's `/docs?_rsc=…`) would otherwise have the chaos crawls
fail the page's document itself. An error thrown by a third-party script (an
ad or analytics embed) is labelled as such and rated at most medium, and a
"Failed to load resource" 401 / 403 (usually a logged-out session check) is
low.

If every page fails with `net::ERR_CERT_AUTHORITY_INVALID`, the proxy
intercepts TLS and Chromium does not trust its CA. Playwright's Chromium
reads the NSS store in `~/.pki/nssdb`, so add the proxy's CA there
(`certutil` is in `libnss3-tools`):

```bash
certutil -A -d sql:$HOME/.pki/nssdb -n corp-proxy -t "C,," -i /path/to/proxy-ca.crt
```

Do not use `--ignore-certificate-errors` or a SPKI allow-list for the
proxy's key instead. Chromium applies either one to every connection that
goes through the proxy, so it stops verifying the real sites' certificates
as well.

If the crawl barely reached the site (one page with no links, or a nearly
empty start page it got no further than), the report opens with a warning
instead of reading as a clean site. That happens with a bot check, a rate
limit, a consent wall, or a site that needs `--storage-state`. A light start
page alone is no warning: a small static site has one too. Neither warning is
given for a start page that did not load, which says so instead (and the scan
CLI exits 2 when nothing answered there at all). The crawler's own
navigation errors (`page.goto: Timeout …`, PageError type `navigation`) are
not reported as the site's exceptions; the page that failed to load is. A page that fails in a chaos
crawl counts against the fault only if the fault hit that page's load.

The crawls' own `report.warnings` (what made a crawl test less than it was
set up to: a `crawler.seedFromSitemap` that could not be read, a chaos
crawl's fault that matched nothing) are listed once each in the terminal
summary (`⚠️  crawl warning: …`), in the Markdown, and as `warnings` in
`scan-report.json`.

A same-site URL that redirects to another origin (a `/chat` that 302s to a
Discord invite) is recorded with the page's `redirectedTo` and counted as a
blocked external navigation; nothing of the other site is crawled or
reported, and the redirect is an [`open-redirect`](#open-redirects) finding
(`low`, its target not being in the URL). A 302 to a host that is down is
the same redirect, not a page that failed to load. The same goes for a click that ends up off-site (Wikipedia's
"Create account" redirects to auth.wikimedia.org): the step records
`leftSiteTo`, carries no measurement, and the crawler goes back to the page;
the site's redirect that took it there is an `open-redirect` finding too.
Static files a page fetches with `fetch()` (CSS chunks, WebAssembly, 3D
models) are not treated as API endpoints either, and neither are the pages
the crawled ones link to: a router prefetching a linked route's data
(`/docs/z-index?_rsc=…`) is navigation, not the app's API.

A same-site URL that serves something other than HTML (an Atom feed, a JSON
file) is recorded with its `contentType` and nothing else: the browser shows
its own viewer for it, and an XML tree of a feed is thousands of DOM nodes
that are not the site's. A click that opens one is backed out of
(`openedFile`).

The browser's language is the host's locale as a valid tag. A container or
CI runner with a POSIX locale would otherwise give `navigator.language` as
`en-US@posix`, which a page's `new Intl.Locale(navigator.language)` rejects.

## What it does not see

- Bugs that show no error: wrong totals, a button that does nothing.
  These need an oracle, meaning an invariant or a model; see the skill.
- Worker traffic, and the in-page metrics of cross-origin iframes (only
  their network is measured).
- Pages the random crawl does not reach: forms that need valid input, or
  flows behind a login without `--storage-state`. Raise `--max-pages`, or
  start from the site's sitemap with `--sitemap`.
