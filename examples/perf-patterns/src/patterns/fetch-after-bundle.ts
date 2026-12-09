import { definePattern, handler, html, json, page, type Variant } from "../pattern.js";

const BUNDLE_DELAY_MS = 300;
const DATA_DELAY_MS = 300;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The app's bundle requests the first screen's data when it starts. Nothing in
// the HTML names that request, so on the slow page the browser only learns
// about it once the bundle has downloaded and run. The fixed page preloads it
// from <head>, so it starts with the bundle and the bundle's fetch() picks up
// the preloaded response.
const head: Record<Variant, string> = {
  slow: `<script src="/js/app.js" defer></script>`,
  fixed: `<link rel="preload" as="fetch" href="/api/feed" crossorigin="anonymous">
<script src="/js/app.js" defer></script>`,
};

const APP_JS = `(async function () {
  const feed = await (await fetch("/api/feed")).json();
  document.getElementById("feed").innerHTML = feed.items.map((t) => "<li>" + t + "</li>").join("");
})();
`;

const ITEMS = Array.from({ length: 10 }, (_, i) => `Post ${i + 1}`);

export default definePattern({
  id: "fetch-after-bundle",
  title: "First screen's data requested only after the bundle runs",
  category: "network",
  description: `The page's script bundle (${BUNDLE_DELAY_MS} ms) fetches the feed the first screen shows (${DATA_DELAY_MS} ms) when it starts. The HTML does not name the feed request, so the browser cannot start it until the bundle has arrived and run: the data request waits a whole round trip it does not depend on.`,
  fix: 'Name the request in the HTML so it starts with the bundle: <link rel="preload" as="fetch" crossorigin> (the crossorigin mode must match the fetch()), or inline the first screen\'s data in the document.',
  routes: (variant) => ({
    "/": html(
      page(
        "Feed",
        `<h1>Feed</h1>
<ul id="feed"><li>Loading…</li></ul>`,
        head[variant],
      ),
    ),
    "/js/app.js": handler(async (_req, res) => {
      await sleep(BUNDLE_DELAY_MS);
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(APP_JS);
    }),
    "/api/feed": json({ items: ITEMS }, { delayMs: DATA_DELAY_MS }),
  }),
  crawl: {
    maxPages: 1,
    maxActionsPerPage: 0,
    seed: 1,
  },
  expect: {
    key: "/ :: load",
    metric: "network.settledMs",
    direction: "lower",
    // slow: bundle, then feed, ~600 ms; fixed: both together, ~300 ms.
    minImprovement: { ratio: 1.5, absolute: 150 },
    alsoExpect: [
      {
        // slow: document, bundle, feed = 3 waves; fixed: document, then bundle + feed = 2.
        metric: "network.waves",
        direction: "lower",
        minImprovement: { absolute: 1 },
      },
    ],
  },
});
