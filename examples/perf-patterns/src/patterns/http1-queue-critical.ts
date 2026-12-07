import { definePattern, handler, html, json, page, type Routes, type Variant } from "../pattern.js";
import { noisePng } from "../png.js";

const THUMBS = 12;
const THUMB_PX = 80;
const THUMB_DELAY_MS = 300;
const PRICE_DELAY_MS = 50;
const APP_DELAY_MS = 50;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const thumbs = Array.from({ length: THUMBS }, (_, i) => noisePng(THUMB_PX, 100 + i));

// The server speaks HTTP/1.1, where a browser opens at most six connections
// per host and a connection carries one request at a time. The slow page asks
// for twelve thumbnails from the gallery far below the fold as it loads: six
// take every connection for THUMB_DELAY_MS and the other six wait for them.
// The app's script asks for the price, which the first screen shows, once it
// has loaded; by then every connection is busy and a backlog of thumbnails is
// ahead of it, so it waits for a connection to free up. The fixed page
// lazy-loads the gallery, so the price request finds a free connection.
const loading: Record<Variant, string> = { slow: "eager", fixed: "lazy" };

const APP_JS = `fetch("/api/price").then((r) => r.json()).then((p) => { document.getElementById("price").textContent = p.label; });
`;

export default definePattern({
  id: "http1-queue-critical",
  title: "Critical request queued behind offscreen images on HTTP/1.1",
  category: "network",
  description: `The page shows a price fetched from /api/price (${PRICE_DELAY_MS} ms) above the fold, and a gallery of ${THUMBS} thumbnails (${THUMB_DELAY_MS} ms each) far below it. On HTTP/1.1 the browser opens at most six connections to the host; the thumbnails start first and take all six, so the price request, which the app's script sends once it has loaded, waits in the browser's queue behind them before it is even sent. In the waterfall this is one wave whose bars end in steps of six.`,
  fix: 'Do not spend the connections on what the first screen does not show: loading="lazy" on offscreen images (and fetchpriority on what matters). Serving the site over HTTP/2 or HTTP/3, which multiplex one connection, removes the six-request limit.',
  routes: (variant) => {
    const routes: Routes = {
      "/": html(
        page(
          "Offer",
          `<p class="label">Today's offer</p>
<p id="price" class="price"></p>
<div class="spacer"></div>
<h2>Gallery</h2>
<div class="gallery">${thumbs
            .map((_, i) => `<img src="/img/thumb-${i}.png" width="${THUMB_PX}" height="${THUMB_PX}" loading="${loading[variant]}" alt="">`)
            .join("")}</div>
<script src="/js/app.js" defer></script>`,
          `<style>
  body { margin: 0; font: 16px/1.5 system-ui, sans-serif; }
  .label { margin: 16px; font-size: 14px; }
  .price { margin: 16px; min-height: 120px; font-size: 96px; font-weight: 700; }
  /* Far below the fold, past the browser's lazy-load distance. */
  .spacer { height: 6000px; }
</style>`,
        ),
      ),
      "/js/app.js": handler(async (_req, res) => {
        await sleep(APP_DELAY_MS);
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
        res.end(APP_JS);
      }),
      "/api/price": json({ label: "$128 — 40% off this week" }, { delayMs: PRICE_DELAY_MS }),
    };
    thumbs.forEach((png, i) => {
      routes[`/img/thumb-${i}.png`] = handler(async (_req, res) => {
        await sleep(THUMB_DELAY_MS);
        res.writeHead(200, { "content-type": "image/png", "content-length": png.length, "cache-control": "no-store" });
        res.end(png);
      });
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
    // The price is the largest text on the first screen, so LCP is when it paints.
    metric: "page.vitals.LCP.value",
    direction: "lower",
    // slow: the price waits in the queue behind the thumbnails, ~750 ms measured
    // (`pnpm report`); fixed: script, then price, ~140 ms.
    minImprovement: { ratio: 2, absolute: 150 },
  },
});
