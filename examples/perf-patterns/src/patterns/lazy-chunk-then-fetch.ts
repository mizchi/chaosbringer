import { definePattern, handler, html, json, page, type Variant } from "../pattern.js";

const CHUNK_DELAY_MS = 250;
const DATA_DELAY_MS = 250;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The reports view is split into its own chunk, loaded when the user opens
// it. On the slow page the chunk is also what starts the data request
// (fetch-on-render), so the click waits for the chunk, then for the data:
// two round trips in a row. The fixed page starts both on the click, so the
// data arrives while the chunk is still loading.
const onClick: Record<Variant, string> = {
  slow: `const { renderReports } = await import("/js/reports.js");
    await renderReports(document.getElementById("view"));`,
  fixed: `const [{ renderReports }, data] = await Promise.all([
      import("/js/reports.js"),
      fetch("/api/reports").then((r) => r.json()),
    ]);
    await renderReports(document.getElementById("view"), data);`,
};

// The chunk renders whatever data it is given, and fetches it itself when it
// is given none (the slow page's call).
const REPORTS_JS = `export async function renderReports(el, data) {
  data ??= await (await fetch("/api/reports")).json();
  el.innerHTML = data.rows.map((r) => "<tr><td>" + r.name + "</td><td>" + r.total + "</td></tr>").join("");
}
`;

const ROWS = Array.from({ length: 12 }, (_, i) => ({ name: `Region ${i + 1}`, total: 1000 + i * 37 }));

export default definePattern({
  id: "lazy-chunk-then-fetch",
  title: "Lazy-loaded view fetches its data only after its chunk arrives",
  category: "network",
  description: `Opening the reports view loads its code-split chunk (${CHUNK_DELAY_MS} ms), and only the chunk's code starts the request for the view's data (${DATA_DELAY_MS} ms). Code splitting saved bytes on load but put a second round trip on every click: the chunk and the data are independent, yet they arrive one after the other.`,
  fix: "Start the data request on the click (or in the route's loader), beside the import(), and hand the data to the view: render-as-you-fetch instead of fetch-on-render.",
  routes: (variant) => ({
    "/": html(
      page(
        "Admin",
        `<h1>Admin</h1>
<button id="open" type="button">Open reports</button>
<table id="view"></table>
<script>
  document.getElementById("open").addEventListener("click", async () => {
    ${onClick[variant]}
  });
</script>`,
      ),
    ),
    "/js/reports.js": handler(async (_req, res) => {
      await sleep(CHUNK_DELAY_MS);
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(REPORTS_JS);
    }),
    "/api/reports": json({ rows: ROWS }, { delayMs: DATA_DELAY_MS }),
  }),
  crawl: {
    maxPages: 1,
    // One click: a second one finds the chunk in the module map already and
    // reads like the fix (one wave), which would blur the comparison.
    maxActionsPerPage: 1,
    seed: 1,
    actionWeights: { scroll: 0 },
  },
  expect: {
    key: "/ :: click *",
    metric: "network.settledMs",
    direction: "lower",
    // slow: chunk, then data, ~500 ms; fixed: both together, ~250 ms.
    minImprovement: { ratio: 1.5, absolute: 150 },
    alsoExpect: [
      {
        // slow: 2 waves (chunk, then data); fixed: 1.
        metric: "network.waves",
        direction: "lower",
        minImprovement: { absolute: 1 },
      },
    ],
  },
});
