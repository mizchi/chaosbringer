# @mizchi/roadrunner

Experimental, not on npm yet. One small layer that only expresses "hold a
browser and drive it", shared by chaosbringer, lightbringer and other tools.

## Entries

| Import | What it is | Status |
|---|---|---|
| `@mizchi/roadrunner` | Contract types and pure logic. Imports no driver and no `node:*` module, so it loads in a Worker. | Types, `assertSessionSpec`, capability helpers, errors |
| `@mizchi/roadrunner/playwright` | Playwright adapter for chromium / firefox / webkit (launch, connectOverCDP, bind) | Empty until [#229](https://github.com/mizchi/chaosbringer/issues/229) |
| `@mizchi/roadrunner/cdp` | CDP-over-WebSocket adapter for Chrome and kitesurf | Empty until [#233](https://github.com/mizchi/chaosbringer/issues/233) |

## The contract

- **Session**: `openBrowser(spec)` and `withBrowser(spec, fn)` (closes the browser whether `fn` resolves or throws). `spec` is `{ engine, mode: "launch", headless?, launchOptions?, bind? }` or `{ engine, mode: "connect", endpoint }`; `bind` is valid only with `launch`. A missing browser is a `MissingBrowserError` carrying a fix hint.
- **BrowserHandle**: `newPage(contextOptions)` (an isolated context), `version()`, `capabilities`, `close()`, `native`.
- **PageHandle**: `goto(url, loadOptions)`, `evaluate`, `addInitScript`, `screenshot`, `setViewport`, `on(event, handler)` (returns an unsubscribe), `close`, `native`, and `cdp?` where the connection speaks CDP.
- **Capabilities**: engine, CDP availability and domains, `PerformanceObserver.supportedEntryTypes`, and the network interception point, each probed per connection as yes / no / unknown. Use `isYes`, `cdpDomainSupport` and `entryTypeSupport`; unknown is never yes.

## Boundaries

`scripts/check-boundaries.mjs` (repo root) enforces that the core imports no
`node:*` / `playwright*` / `puppeteer*`, and that roadrunner imports neither
chaosbringer nor lightbringer.
