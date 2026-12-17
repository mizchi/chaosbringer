import { definePattern, handler, html, page, type Routes, type Variant } from "../pattern.js";

// Each third-party response takes this long (a vendor's server, farther away).
const HOP_MS = 200;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A script that, once it runs, adds the next one. `next` is a path on the
// vendor's host, or null for the last script, which sends the beacon.
function injector(next: string | null): string {
  return next
    ? `(function(){var s=document.createElement("script");s.async=true;s.src=new URL(${JSON.stringify(next)},document.currentScript.src).href;document.head.appendChild(s);})();`
    : `(function(){fetch(new URL("/collect?e=pageview",document.currentScript.src).href,{mode:"no-cors",keepalive:true});})();`;
}

// Slow: an inline snippet adds the vendor's loader, the loader adds the tag
// manager, the tag manager adds the analytics tag, which sends the beacon:
// each script is discovered only after the one before has downloaded and run.
// Fixed: the page names the tags it always loads in the HTML (async), so they
// all start with the document; only the beacon waits for the tag.
const SCRIPTS: Record<Variant, Record<string, string>> = {
  slow: {
    "/loader.js": injector("/gtm.js"),
    "/gtm.js": injector("/analytics.js"),
    "/analytics.js": injector(null),
  },
  fixed: {
    "/loader.js": "",
    "/gtm.js": "",
    "/analytics.js": injector(null),
  },
};

export default definePattern({
  id: "script-injected-tag-chain",
  title: "Third-party scripts that inject each other",
  category: "network",
  description: `An inline snippet injects a vendor loader, which injects a tag manager, which injects the analytics tag, which sends a beacon. No script is visible to the browser until the one before it has downloaded (${HOP_MS} ms from the vendor's host) and run, so the beacon goes out after four round trips, and the preload scanner, which only reads the HTML, never sees any of them.`,
  fix: "Put the tags the page always loads in the HTML as <script async src> (with a preconnect to the vendor's host), so they start with the document; keep the tag manager for rule-based tags only.",
  routes: (variant, { thirdPartyOrigin }) => ({
    "/": html(
      page(
        "Landing",
        `<h1>Our product</h1>
<p>It does the thing, fast.</p>
${
  variant === "slow"
    ? `<script>(function(){var s=document.createElement("script");s.async=true;s.src=${JSON.stringify(`${thirdPartyOrigin}/loader.js`)};document.head.appendChild(s);})();</script>`
    : `<script async src="${thirdPartyOrigin}/gtm.js"></script>
<script async src="${thirdPartyOrigin}/analytics.js"></script>`
}`,
      ),
    ),
  }),
  thirdPartyRoutes: (variant) => {
    const routes: Routes = {};
    for (const [path, body] of Object.entries(SCRIPTS[variant])) {
      routes[path] = handler(async (_req, res) => {
        await sleep(HOP_MS);
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
        res.end(body);
      });
    }
    routes["/collect"] = handler(async (_req, res) => {
      await sleep(HOP_MS);
      res.writeHead(204, { "cache-control": "no-store" });
      res.end();
    });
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
    // slow: loader, tag manager, tag, beacon, ~4 × 200 ms; fixed: tags, then beacon, ~2 × 200 ms.
    minImprovement: { ratio: 1.5, absolute: 250 },
    alsoExpect: [
      {
        // slow: document + 4 = 5 waves; fixed: document, tags, beacon = 3.
        metric: "network.waves",
        direction: "lower",
        minImprovement: { absolute: 2 },
      },
    ],
  },
});
