import { definePattern, handler, html, page, type Variant } from "../pattern.js";

// One round trip of server work per endpoint (a lookup each).
const HOP_MS = 150;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Each step really needs the previous answer: the tenant comes from the
// config, the token from the tenant, the dashboard from the token. Unlike
// independent requests, these cannot be started together in the browser. The
// slow page walks the chain over the network, one round trip per link; the
// fixed page asks one endpoint, which walks the same chain on the server,
// next to the data.
const loader: Record<Variant, string> = {
  slow: `async function load() {
    const config = await (await fetch("/api/config")).json();
    const session = await (await fetch("/api/session?tenant=" + config.tenant)).json();
    return (await fetch("/api/dashboard?token=" + session.token)).json();
  }`,
  fixed: `async function load() {
    return (await fetch("/api/bootstrap")).json();
  }`,
};

const CONFIG = { tenant: "acme" };
const SESSION = { token: "t-acme-1" };
const DASHBOARD = { widgets: ["revenue", "signups", "churn"], tenant: "acme" };

const jsonRes = (body: unknown) =>
  handler(async (_req, res) => {
    await sleep(HOP_MS);
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  });

export default definePattern({
  id: "dependent-chain-combine",
  title: "Dependent request chain walked over the network",
  category: "network",
  description: `The dashboard needs a tenant from /api/config, then a token from /api/session, then its data from /api/dashboard: each request needs the previous answer, so Promise.all cannot help. Every link is a round trip (${HOP_MS} ms here), so the data arrives after three.`,
  fix: "Move the chain to the server: one endpoint (a bootstrap / BFF route, or a GraphQL query) resolves config, session and data next to each other and answers once.",
  routes: (variant) => ({
    "/": html(
      page(
        "Dashboard",
        `<h1>Dashboard</h1>
<pre id="out">Loading…</pre>
<script>${loader[variant]}
  load().then((data) => { document.getElementById("out").textContent = JSON.stringify(data, null, 2); });
</script>`,
      ),
    ),
    "/api/config": jsonRes(CONFIG),
    "/api/session": jsonRes(SESSION),
    "/api/dashboard": jsonRes(DASHBOARD),
    // The same three lookups, done in-process: one round trip.
    "/api/bootstrap": jsonRes(DASHBOARD),
  }),
  crawl: {
    maxPages: 1,
    maxActionsPerPage: 0,
    seed: 1,
  },
  expect: {
    key: "/ :: load",
    metric: "network.waves",
    direction: "lower",
    // slow: document + 3 serial requests = 4 waves; fixed: document + 1 = 2.
    minImprovement: { ratio: 1.5, absolute: 2 },
    alsoExpect: [
      {
        // slow: ~3 × 150 ms; fixed: ~150 ms.
        metric: "network.settledMs",
        direction: "lower",
        minImprovement: { ratio: 2, absolute: 200 },
      },
    ],
  },
});
