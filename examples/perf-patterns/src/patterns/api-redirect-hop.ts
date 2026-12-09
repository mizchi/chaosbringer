import { definePattern, handler, html, page, type Routes, type Variant } from "../pattern.js";

// One round trip to the API server, redirect or not.
const RTT_MS = 200;
const RESOURCES = ["products", "categories", "banners", "cart"] as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The API's canonical URLs end in a slash (`/api/products/`), and it redirects
// the bare form there. The slow page calls the bare form, so every request
// costs two round trips: the redirect, then the answer. The redirect reuses
// the request's id in the browser, so the waterfall shows one long bar per
// request and no extra wave: the wave count does not change, only the time.
const prefix: Record<Variant, (r: string) => string> = {
  slow: (r) => `/api/${r}`,
  fixed: (r) => `/api/${r}/`,
};

export default definePattern({
  id: "api-redirect-hop",
  title: "API calls that pass through a redirect",
  category: "network",
  description: `The page calls /api/products, /api/categories, … and the API answers each with a 308 to the same path with a trailing slash. The browser follows it, so every call is two round trips (${RTT_MS} ms each here) instead of one. The redirect hop does not show as a wave of its own (it is the same request in the browser's eyes), so it is visible only in the time.`,
  fix: "Call the canonical URL (the one the redirect points to); if old clients need the redirect, keep it, but fix the URLs your own front end builds.",
  routes: (variant) => {
    const routes: Routes = {
      "/": html(
        page(
          "Shop",
          `<h1>Shop</h1>
<pre id="out">Loading…</pre>
<script>
  Promise.all(${JSON.stringify(RESOURCES.map(prefix[variant]))}.map((u) => fetch(u).then((r) => r.json())))
    .then((data) => { document.getElementById("out").textContent = JSON.stringify(data); });
</script>`,
        ),
      ),
    };
    for (const r of RESOURCES) {
      routes[`/api/${r}`] = handler(async (_req, res) => {
        await sleep(RTT_MS);
        res.writeHead(308, { location: `/api/${r}/`, "cache-control": "no-store" });
        res.end();
      });
      routes[`/api/${r}/`] = handler(async (_req, res) => {
        await sleep(RTT_MS);
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ resource: r, items: [1, 2, 3] }));
      });
    }
    return routes;
  },
  crawl: {
    maxPages: 1,
    maxActionsPerPage: 0,
    seed: 1,
  },
  expect: {
    key: "/ :: load",
    metric: "network.settledMs",
    direction: "lower",
    // slow: redirect + answer, ~400 ms; fixed: the answer, ~200 ms.
    minImprovement: { ratio: 1.5, absolute: 120 },
  },
});
