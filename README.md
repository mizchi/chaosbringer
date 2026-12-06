# chaosbringer

Chaos testing toolkit for web apps. A Playwright-based crawler injects faults at every layer a browser test can reach — network, page lifecycle, JS runtime — and a sibling `@mizchi/server-faults` covers the layer the browser cannot reach: inside the server process. Same `traceparent`, one report.

## Where each package fits

`chaosbringer` only injects faults that a **browser-driven** test can reach. Server-internal failure modes need a sibling library. Pick the layer before reaching for a fault provider:

| Layer | Library | What it touches | When to use |
|---|---|---|---|
| **Application state** | `chaos({ setup })` hook | Backend rows, storage state, fixtures (via Playwright `page.request`) | "Crawler needs N todos to navigate" |
| **Network** | [`chaosbringer`](packages/chaosbringer) `faults.*` | HTTP between browser and server (Playwright `route()`) | "What does the UI do when `/api/x` is 500 / slow / aborted" |
| **Page lifecycle / runtime** | [`chaosbringer`](packages/chaosbringer) `lifecycleFaults` / `runtimeFaults` | Browser DOM, storage wipe, CPU throttle, `fetch` / clock monkey-patches | "Does the SPA recover when localStorage gets wiped mid-action" |
| **Server-side** | [`@mizchi/server-faults`](packages/server-faults) | Inside the server process, before the handler runs | "Do the server's OTel traces / metrics show the fault, and does the handler degrade gracefully" |
| **Cloudflare bindings** | [`@mizchi/cf-faults`](packages/cf-faults) | KV / Service Binding wrappers | "How does the Worker behave when its KV throws" |
| **Kitesurf egress** (experimental) | [`@mizchi/kitesurf-faults`](packages/kitesurf-faults) | The same network `FaultRule`s, run on the `fetch(request)` transport behind Kitesurf's `EngineHost.egress`, after the engine's own request policy | "Does the page recover from a 503 when it runs in Kitesurf instead of Chromium" |

**Common confusion:** `faults.status(500, …)` from chaosbringer **does not produce server-side telemetry** — the route is intercepted in the browser, the server is never called. To see a fault inside the server's OTel trace, mount `@mizchi/server-faults` *and* run both layers together. See [`docs/recipes/server-side-correlation.md`](docs/recipes/server-side-correlation.md).

## Packages

| Package | What it is |
|---|---|
| [`chaosbringer`](packages/chaosbringer) | Playwright-based chaos crawler — CLI + library |
| [`@mizchi/server-faults`](packages/server-faults) | Framework-agnostic server-side fault injection (5xx + latency) for Web Standard `Request`/`Response`. Adapters for hono / express / fastify / koa. |
| [`@mizchi/playwright-faults`](packages/playwright-faults) | Playwright fault-injection primitives (network route, page lifecycle, JS runtime monkey-patch) — extracted from chaosbringer for direct Playwright Test use |
| [`@mizchi/playwright-v8-coverage`](packages/playwright-v8-coverage) | V8 precise-coverage collector for Playwright (CDP `Profiler.takePreciseCoverage`) with novelty-scoring helpers |
| [`@mizchi/cf-faults`](packages/cf-faults) | Cloudflare Worker binding wrappers (KV / Service Binding) for chaos injection |
| [`@mizchi/kitesurf-faults`](packages/kitesurf-faults) | Experimental, not on npm yet. Runs network `FaultRule`s (status / abort / bounded delay) on a `fetch(request)` transport such as Kitesurf's `EngineHost.egress`. Integration example: [`examples/kitesurf-faults`](examples/kitesurf-faults) |
| [`@mizchi/roadrunner`](packages/roadrunner) | Experimental, not on npm yet. One contract for holding and driving a browser (session, browser and page handles, capabilities as yes/no/unknown); Playwright and CDP adapters to follow |

## 30-second tour

```bash
pnpm add chaosbringer playwright @playwright/test
npx playwright install chromium

# crawl localhost, exit 0/1 on errors, print a Repro: line you can paste into CI
chaosbringer --url http://localhost:3000 --max-pages 20 --strict
```

Pointing it at a site you know nothing about? `chaosbringer scan` sweeps it in one command: a clean crawl with perf measurement, the same crawl with the site's API calls failing (500 / network error / no response), and a ranked report of bugs, fragile error handling and slow spots, each perf finding linked to the [perf-patterns catalog](examples/perf-patterns/README.md) entries with the same signal. See [`docs/recipes/scan.md`](docs/recipes/scan.md).

Want it to do something rather than look around? `chaosbringer drive --url … --goal "…"` operates the browser towards a goal, one action at a time, from the page's accessibility snapshot. The checks keep running on the way, the run can be recorded on video with every action annotated, and a run that reaches its goal is saved as a recipe you can verify and replay. See [`docs/recipes/drive.md`](docs/recipes/drive.md).

```bash
chaosbringer scan --url https://staging.example.com --exclude /logout   # → chaosbringer-scan/scan-report.md
```

To watch a crawl in an existing terminal-browser tab, run `terminal-browser open http://localhost:3000`, then `chaosbringer --url http://localhost:3000 --terminal-browser`. See the [package guide](packages/chaosbringer/README.md#preview-a-crawl-in-an-existing-chromium-tab).

```ts
// or programmatically — fault injection + invariants in 15 lines
import { chaos, faults } from "chaosbringer";

const { passed, report } = await chaos({
  baseUrl: "http://localhost:3000",
  seed: 42,
  faultInjection: [
    faults.status(500, { urlPattern: /\/api\//, probability: 0.3 }),
    faults.delay(2000, { urlPattern: /\/api\//, probability: 0.1 }),
  ],
  invariants: [
    { name: "has-h1", when: "afterLoad", check: async ({ page }) =>
        (await page.locator("h1").count()) > 0 || "missing <h1>" },
  ],
});

console.log(report.reproCommand); // chaosbringer --url … --seed 42 …
process.exit(passed ? 0 : 1);
```

The full feature list, CLI reference, and report-shape walkthrough live in [`packages/chaosbringer/README.md`](packages/chaosbringer/README.md).

## Cookbook — "I want to…"

Task-oriented snippets, ~30-60 lines each, indexed by what you're trying to do:

- [`docs/cookbook/`](docs/cookbook/) — index of all recipes. Highlights:
  - [Fail CI on latency / error regression](docs/cookbook/ci-slo-gating.md) (`assertSlo`)
  - [Wire chaos into GitHub Actions](docs/cookbook/github-actions.md)
  - [Read cause-and-effect from the fault timeline](docs/cookbook/chaos-under-load.md)
  - [Ramp fault probability to find the breaking point](docs/cookbook/probability-ramp.md)
  - [Multiple per-worker logged-in identities](docs/cookbook/per-worker-auth.md)
  - [Standard invariants toolkit](docs/cookbook/invariant-toolkit.md) (toast / state-machine / response shape / monotonic)
  - [Which fault layer for which bug](docs/cookbook/fault-layer-cheatsheet.md)
  - [Fail the first call, pass the retry](docs/cookbook/deterministic-schedules.md) (`schedule`)
  - [Find out what actually broke](docs/cookbook/debugging-failures.md) (errors → artifacts → HAR replay)
  - [Realistic think-time shaping](docs/cookbook/think-time-shaping.md)
  - [Grow an AI skill library (Goals + Recipes)](docs/cookbook/ai-recipe-skills.md) — `recipeDriver` replays verified trajectories without LLM calls. See [`examples/recipe-skills/`](examples/recipe-skills/README.md).
  - [The AI ↔ Recipe flywheel](docs/cookbook/ai-flywheel.md) — full A→B→C→D loop: AI discovers, verifier promotes, production replays cheaply under chaos, `investigate()` turns failures into regression recipes.
  - [Attack login / signup forms (OWASP-aligned)](docs/cookbook/auth-attack-driver.md) — `authAttackDriver` runs weak-password, username-enumeration, SQLi, XSS, and rate-limit checks against detected auth forms.
  - [Concepts borrowed from browser-harness + WebMCP](docs/cookbook/browser-harness-concepts.md) — `loadPageScenarios` (app self-declares scenarios), markdown skill seeds, domain-scoped recipe lookup, per-step screenshots, coordinate-fallback clicks, `repairRecipe` for surviving UI drift.
  - [Recipe composition + delta-debugged regressions](docs/cookbook/recipe-composition.md) — `requires` actually chains (auto-runs login before checkout), `investigate({ minimize: true })` shrinks AI reproductions to 1-minimal traces.
  - [Load-test your whole recipe library](docs/cookbook/load-from-recipe-store.md) — `scenarioLoadFromStore` + `{{var}}` recipe templating drives N workers through verified recipes with per-iteration variables.
  - [Production-safe recipe runs](docs/cookbook/production-safety.md) — storage-state snapshots short-circuit repeated `auth/login` runs; version history + rollback let you undo a bad `repairRecipe`.

## Recipes — feature explanations

Longer-form "what does this feature do and why" docs:

- [`docs/recipes/scan.md`](docs/recipes/scan.md) — `chaosbringer scan`: sweep an unknown site for bugs, missing API-failure handling and slow spots in one command, with a ranked, catalog-linked report.
- [`docs/recipes/drive.md`](docs/recipes/drive.md) — `chaosbringer drive`: operate the browser towards a goal (a model or a plan) over the accessibility snapshot, with the checks running, a video of the run, and a replayable recipe that holds a typed password as `{{password}}`, kept out of every output.
- [`docs/recipes/drivers.md`](docs/recipes/drivers.md) — Pluggable action-selection strategies (AI-per-step, form-aware, pentest payloads, scripted journeys, parallel shards).
- [`docs/recipes/data-safety.md`](docs/recipes/data-safety.md) — Invariant presets for bad and hostile data that reached the page without making it throw: `undefined` or `NaN` on screen, a blank page, a polluted `Object.prototype`, injected markup or a script URL carrying a canary, a `?next=` that sends the user to another site. How to turn them on (in code, or `--invariants` / `--data-safety` on the crawl and `scan`), deliver the data (`faults.status(200, { body })`, `payloadDriver`, a query string) and which canaries to use.
- [`docs/recipes/scenario-load.md`](docs/recipes/scenario-load.md) — Light load (10 workers × 5min) running scripted user journeys, optionally under chaos. Latency p50/p95/p99 per step + per endpoint + per-second timeline. See [`examples/load-with-chaos/`](examples/load-with-chaos/README.md) for a runnable demo.
- [`docs/recipes/seeding-data.md`](docs/recipes/seeding-data.md) — How to seed backend state before a chaos run, including the gotcha where seed `POST`s get eaten by the chaos middleware itself.
- [`docs/recipes/server-side-correlation.md`](docs/recipes/server-side-correlation.md) — Wire chaosbringer + `@mizchi/server-faults` so server-side fault events join chaosbringer's report by W3C `traceparent`.
- [`docs/recipes/model-driven-faults.md`](docs/recipes/model-driven-faults.md) — Enumerate the failure space with a temporal-logic model (Quint) instead of sampling it with probabilities: one deterministic run per reachable state, the model as oracle, and unreachable states reported rather than silently missing. Includes the timing solver: `chaosbringer model calibrate` measures what the machine can honour, and probe windows / delays are solved from it instead of hand-picked. Includes counterexample shrinking: `chaosbringer model shrink` re-runs smaller candidates until it has the smallest schedule that still fails the same way, and reports whether it finished or merely stopped.

## Examples

Runnable demos under [`examples/`](examples/), workspace-linked to the local packages so changes flow through immediately. CI runs them end-to-end on every PR (`example-tests` matrix in `.github/workflows/ci.yml`):

- **[`examples/cloudflare-worker/`](examples/cloudflare-worker/)** — Hono on Cloudflare Worker (via `wrangler dev`) + `@mizchi/server-faults` (with `metadataHeader: true` + `bypassHeader`) + chaosbringer driver (with `server: { mode: "remote" }`). Boots both processes and demonstrates the orchestration shipped in the recipes above. Also carries a `model/` directory: model-driven fault coverage applied retroactively to this app, which found four write-path bugs its own chaos run never surfaced.
- **[`examples/playwright-test/`](examples/playwright-test/)** — chaosbringer inside an `@playwright/test` suite via the `chaos` fixture. Both `chaosTest` and `withChaos()` extension patterns in one file.
- **[`examples/load-with-chaos/`](examples/load-with-chaos/)** — `scenarioLoad` running 5 virtual users through a shopping journey while 10% of `/api/*` is forced to 500. Boots its own in-process HTTP server. Shows per-step latency rollups, the per-second timeline sparkline, and fault-rule injection stats co-existing in one report.
- **[`examples/model-faults/patterns/`](examples/model-faults/patterns/)** — Real-world async patterns, one model each: retry idempotency (a retry that double-charges), token-refresh stampede (two 401s, two refreshes), timeout ladder (slow vs never). Each catches a bug class that is invisible on screen, and each asserts both directions — the buggy variant must fail, the fixed one must pass.
- **[`examples/model-faults/`](examples/model-faults/)** — Model-driven fault coverage: a Quint model of a checkout page's load contract enumerates 16 failure states (2 more proved unreachable), each replays as a deterministic run with the model as oracle. The buggy variant fails 11 of 16 plans with 13 mismatches — an unbounded load and an eager-start/sequential-await whose second rejection escapes; `FIXED=1` passes all 16.
- **[`examples/perf-patterns/`](examples/perf-patterns/)** — A catalog of improvable sample apps for `--perf`: each pattern is a tiny page with a known anti-pattern (layout thrashing, a retry storm that only a 503 fault reveals, …) and its fix. A crawl, with no hand-written scenario, must flag the expected perfKey and metric on the slow variant and show the fix improving it; `pnpm report` writes the results table.
- **[`examples/data-patterns/`](examples/data-patterns/)** — The correctness and security counterpart of perf-patterns: 32 tiny apps, each with a buggy and a fixed variant, that mishandle data they didn't expect (17 bug-data entries: a `null` relation, a truncated body, `NaN` on screen; 11 malicious-data entries: a stored-XSS comment, a `__proto__` key, a `javascript:` URL, an open redirect; plus 4 oracle pages of near misses the checks must stay quiet on). chaosbringer delivers the data (a swapped API response, the query string, tampered storage, a form fill), and three `strict` crawls with the data-safety invariants prove each entry: the buggy variant is flagged on the bad data, the same page is clean on benign data, and the fix is clean on the bad data. `pnpm report` and `pnpm scan-check` write the results tables.
- **[`examples/recipe-skills/`](examples/recipe-skills/)** — Recipe layer demo: hand-written `ActionRecipe` → `verifyAndPromote` across 3 fresh contexts → re-load store from disk → drive the verified recipe through `recipeDriver`. Self-contained, no API key.

## Internal design docs

- `docs/superpowers/specs/` — design specs for non-trivial features (kept under version control so the *why* survives the *what*).
- `docs/superpowers/plans/` — implementation plans corresponding to specs.

These are internal; users do not need to read them. They exist to keep design rationale next to the code.

## Development

```bash
pnpm install
pnpm -F chaosbringer build
pnpm -F chaosbringer test
```

`pnpm -r <script>` runs across every package; `pnpm -F <name> <script>` targets one. Workspace metadata lives in `pnpm-workspace.yaml`.

## Layout

```
chaosbringer/
├── packages/
│   ├── chaosbringer/             # the npm `chaosbringer` package
│   ├── server-faults/            # `@mizchi/server-faults`
│   ├── playwright-faults/        # `@mizchi/playwright-faults`
│   ├── playwright-v8-coverage/   # `@mizchi/playwright-v8-coverage`
│   ├── cf-faults/                # `@mizchi/cf-faults`
│   ├── kitesurf-faults/          # `@mizchi/kitesurf-faults` (experimental)
│   └── roadrunner/               # `@mizchi/roadrunner` (experimental)
├── examples/                     # runnable demos (workspace-linked to packages/*)
├── docs/
│   ├── recipes/                  # task-oriented user docs
│   └── superpowers/              # design specs + plans (internal)
├── rules/                        # boundary rules (astscan / ast-grep), scripts/check-boundaries.mjs
├── package.json                  # workspace root (private, not published)
└── pnpm-workspace.yaml
```

## Contributing / testing

```bash
pnpm install
pnpm -F chaosbringer test              # unit + fixture E2E (no API key needed)
pnpm -F chaosbringer lint              # vp lint over src/ (Oxlint, config in packages/chaosbringer/vite.config.ts), correctness rules as errors (CI runs it)
PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers pnpm -F chaosbringer test       # if you need to point at a shared cache
ANTHROPIC_API_KEY=… pnpm -F chaosbringer test:ai      # opt-in real-AI smoke (issue #95). Costs a few haiku-tier calls per run.
```

Tests, lint and lightbringer's build run through Vite+ (`vp`, pinned in
`pnpm-workspace.yaml`'s catalog). `vp test` runs once; use
`pnpm -F <pkg> exec vp test watch` for watch mode. `vp lint` reads only the
`lint` block of the `vite.config.ts` in its own directory (`vp lint --lsp`: in
the editor's workspace folder), and the repo root has none. So lint through the
package scripts (`pnpm -F chaosbringer lint`, `pnpm -F lightbringer lint`), and
for editor diagnostics run `vp lint --lsp` with packages/chaosbringer or
packages/lightbringer as the workspace folder: at the repo root it falls back
to Oxlint's defaults, as plain oxlint does everywhere, and correctness findings
become warnings.

The `test:ai` smoke exercises the live Anthropic pipeline — Phase A
discovery + Phase D investigation — that no other test in the repo
hits. Without `ANTHROPIC_API_KEY` the suite skips silently.

## License

MIT
