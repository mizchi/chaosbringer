import { describe, expect, it } from "vitest";
import type { ErrorCluster } from "../clusters.js";
import { fakeAction, fakePage, fakeReport, fakeRequest, fakeSpan } from "../perf-fixtures.test-helpers.js";
import type { PagePerfSummary, PerfSpanReport } from "../types.js";
import type { NetworkAdvice } from "lightbringer/core";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  analyzeScan,
  assetIdentity,
  RULE_PATTERNS,
  SCAN_FAULT_NAMES,
  SCAN_THRESHOLDS,
  SCAN_WHERE_CAP,
  type ScanAnalysis,
  type ScanFinding,
} from "./analyze.js";
import { withSidecarRequests } from "./sidecars.js";
import { deriveScanEndpoints, endpointsPattern } from "./endpoints.js";
import { formatScanMarkdown, formatScanSummary } from "./format.js";
import { parseFaults } from "./cli.js";
import { offsiteNavigation } from "../offsite-navigation.js";

const U = "http://localhost:3000";

function cluster(type: ErrorCluster["type"], message: string, urls = [`${U}/`], count = 1): ErrorCluster {
  return {
    key: `${type}|${message}`,
    type,
    fingerprint: message,
    sample: { type, message, timestamp: 0, stack: `Error: ${message}\n    at render (${U}/app.js:10:5)` },
    count,
    urls,
  };
}

function perfPage(o: Partial<PagePerfSummary> = {}): PagePerfSummary {
  return { vitals: {}, network: { totalRequests: 1, totalEncodedKB: 10, fromCacheCount: 0 }, ...o };
}

function vital(value: number) {
  return { value, rating: "", attribution: {} };
}

function span(key: string, patch: (s: PerfSpanReport) => void): PerfSpanReport {
  const s = fakeSpan(key);
  patch(s);
  return s;
}

const rules = (r: ReturnType<typeof analyzeScan>) => r.findings.map((f) => f.rule);

describe("analyzeScan: bugs", () => {
  it("reports failed, 5xx and 4xx pages with where they were linked from", () => {
    const r = analyzeScan(
      fakeReport(
        [
          fakePage(`${U}/`),
          fakePage(`${U}/slow`, undefined, { status: "timeout" }),
          fakePage(`${U}/boom`, undefined, { statusCode: 500 }),
          fakePage(`${U}/gone`, undefined, { statusCode: 404, sourceUrl: `${U}/` }),
        ],
        [],
      ),
    );
    expect(rules(r)).toEqual(["http-5xx", "page-load-failed", "broken-link"]);
    const broken = r.findings.find((f) => f.rule === "broken-link")!;
    expect(broken.severity).toBe("medium");
    expect(broken.evidence[0]).toBe(`${U}/gone: HTTP 404 (linked from ${U}/)`);
  });

  it("turns each error cluster into a finding, exceptions first", () => {
    const r = analyzeScan(
      fakeReport([fakePage(`${U}/`)], [], {
        errorClusters: [
          cluster("console", "something logged"),
          cluster("exception", "TypeError: x is undefined", [`${U}/`, `${U}/a`], 3),
          cluster("network", "https://api.test/x - net::ERR_NAME_NOT_RESOLVED"),
        ],
      }),
    );
    expect(r.findings.map((f) => [f.rule, f.severity])).toEqual([
      ["js-exception", "high"],
      ["console-error", "medium"],
      ["request-failed", "low"],
    ]);
    const ex = r.findings[0]!;
    expect(ex.occurrences).toBe(3);
    expect(ex.evidence).toEqual(["3× on 2 pages", `at render (${U}/app.js:10:5)`]);
    expect(r.counts).toEqual({ high: 1, medium: 1, low: 1 });
  });

  it("drops the console echo of a document that answered 4xx, keeps other failed loads", () => {
    const r = analyzeScan(
      fakeReport([fakePage(`${U}/gone`, undefined, { statusCode: 404 }), fakePage(`${U}/`)], [], {
        errorClusters: [
          cluster("console", "Failed to load resource: the server responded with a status of 404", [`${U}/gone`]),
          cluster("console", "Failed to load resource: net::ERR_FAILED", [`${U}/`]),
        ],
      }),
    );
    expect(r.findings.map((f) => [f.rule, f.where])).toEqual([
      ["broken-link", [`${U}/gone`]],
      ["console-error", [`${U}/`]],
    ]);
  });

  it("lists the files a failed load is about, less the documents the page rules report", () => {
    const message = "Failed to load resource: the server responded with a status of 404 (Not Found)";
    const files = [1, 2, 3, 4, 5, 6, 7].map((i) => `${U}/img/${i}.png`);
    const c: ErrorCluster = {
      ...cluster("console", message, [`${U}/`, `${U}/gone`], 9),
      sample: { type: "console", message, timestamp: 0, resourceUrl: files[0] },
      resourceUrls: [`${U}/gone`, ...files],
    };
    const r = analyzeScan(fakeReport([fakePage(`${U}/`), fakePage(`${U}/gone`, undefined, { statusCode: 404 })], [], { errorClusters: [c] }));
    const f = r.findings.find((x) => x.rule === "console-error")!;
    // The message names no file, so before this the finding said only "9× on 2 pages".
    expect(f.evidence).toEqual(["9× on 2 pages", ...files.slice(0, SCAN_WHERE_CAP).map((u) => `resource: ${u}`)]);
    expect(f.unlisted).toBe(files.length - SCAN_WHERE_CAP);
  });

  it("files axe violations under a11y", () => {
    const c = { ...cluster("invariant-violation", "color-contrast"), invariantNames: ["a11y-axe"] };
    const [f] = analyzeScan(fakeReport([], [], { errorClusters: [c] })).findings;
    expect([f!.rule, f!.category]).toEqual(["a11y-violation", "a11y"]);
  });

  // `scan --invariants data-safety`: a payload that ran was a medium finding,
  // which `--fail-on high` let through, beside a `high` js-exception.
  it("files the data-safety presets as bugs, high when hostile data ran or reached the DOM", () => {
    const data = (name: string, message: string) => ({
      ...cluster("invariant-violation", `[${name}] ${message}`),
      invariantNames: [name],
    });
    const r = analyzeScan(
      fakeReport([], [], {
        errorClusters: [
          data("data.rendered-garbage", 'rendered garbage: NaN in "Total: NaN EUR"'),
          data("data.not-blank", "blank page: 0 characters of visible text in body, fewer than 1"),
          data("data.xss-marker", "XSS marker set: window.__cb_xss_fired"),
          data("data.injected-markup", "injected markup: <b data-cb-injected>"),
          data("data.prototype-pollution", "Object.prototype polluted: cbPolluted"),
          { ...cluster("invariant-violation", "[cart-total] total is wrong"), invariantNames: ["cart-total"] },
        ],
      }),
    );
    expect(r.findings.map((f) => [f.rule, f.severity, f.category, f.title.split(":")[1]?.trim()])).toEqual([
      ["invariant-violation", "high", "bug", "[data.xss-marker] XSS marker set"],
      ["invariant-violation", "high", "bug", "[data.injected-markup] injected markup"],
      ["invariant-violation", "high", "bug", "[data.prototype-pollution] Object.prototype polluted"],
      ["invariant-violation", "medium", "bug", '[data.rendered-garbage] rendered garbage'],
      ["invariant-violation", "medium", "bug", "[data.not-blank] blank page"],
      ["invariant-violation", "medium", "bug", "[cart-total] total is wrong"],
    ]);
    expect(r.findings[0]!.hint).toMatch(/as text/);
  });
});

describe("analyzeScan: open redirects", () => {
  const EVIL = "http://127.0.0.1:4401/phish";
  const go = `${U}/go?next=${encodeURIComponent(EVIL)}`;
  const reflected = offsiteNavigation(go, EVIL, "script");
  const fixed = offsiteNavigation(`${U}/chat`, "http://127.0.0.1:4401/invite", "server-redirect");
  const pages = [
    fakePage(go, undefined, { redirectedTo: EVIL, blockedNavigations: [EVIL], offsiteNavigations: [reflected] }),
    fakePage(`${U}/chat`, undefined, { blockedNavigations: [fixed.to], offsiteNavigations: [fixed] }),
    // Not redirects: a click and an iframe.
    fakePage(`${U}/links`, undefined, {
      offsiteNavigations: [offsiteNavigation(`${U}/links?u=${EVIL}`, EVIL, "click"), offsiteNavigation(`${U}/links`, EVIL, "frame")],
    }),
  ];

  it("raises open-redirect in the security category, high when the page's URL named the target", () => {
    const r = analyzeScan(fakeReport(pages, []));
    const found = r.findings.filter((f) => f.rule === "open-redirect");
    expect(found.map((f) => [f.severity, f.category, f.where])).toEqual([
      ["high", "security", [go]],
      ["low", "security", [`${U}/chat`]],
    ]);
    expect(found[0]!.evidence).toEqual([`${go} -> ${EVIL} (script redirect; target from the "next" query parameter)`]);
    expect(found[0]!.title).toMatch(/^Open redirect/);
    expect(r.counts.high).toBe(1);
  });

  it("counts a redirect the chaos crawls saw again once, and adds one only they saw", () => {
    const other = offsiteNavigation(`${U}/out?url=${EVIL}`, EVIL, "server-redirect");
    const chaosReport = fakeReport([...pages, fakePage(other.from, undefined, { offsiteNavigations: [other] })], []);
    const r = analyzeScan(fakeReport(pages, []), [{ fault: "status", report: chaosReport }]);
    const high = r.findings.find((f) => f.rule === "open-redirect" && f.severity === "high")!;
    expect(high.occurrences).toBe(2);
    expect(high.where).toEqual([go, other.from]);
  });

  it("is the one finding for it when the scan ran the no-offsite-redirect check too, whatever its name", () => {
    // The crawler marks the check's violations (`PageError.offsiteRedirect`).
    const marked = (name: string) => {
      const c = cluster("invariant-violation", `[${name}] open redirect: ${go} -> ${EVIL}`, [go]);
      c.invariantNames = [name];
      c.sample = { ...c.sample, invariantName: name, offsiteRedirect: true };
      return c;
    };
    const r = analyzeScan(fakeReport(pages, [], { errorClusters: [marked("navigation.no-offsite-redirect"), marked("my.redirect-check")] }));
    expect(rules(r).filter((rule) => rule === "invariant-violation")).toEqual([]);
    expect(rules(r).filter((rule) => rule === "open-redirect")).toHaveLength(2);
    // A check of the user's own that happens to say so is still reported.
    const own = cluster("invariant-violation", "[cart] open redirect: wrong", [go]);
    own.invariantNames = ["cart"];
    expect(rules(analyzeScan(fakeReport(pages, [], { errorClusters: [own] }))).filter((rule) => rule === "invariant-violation")).toHaveLength(1);
  });

  it("leaves out a redirect to an allowed origin (an SSO provider)", () => {
    const r = analyzeScan(fakeReport(pages, []), [], { offsiteRedirectAllowed: (url) => url.startsWith("http://127.0.0.1:4401/invite") });
    expect(r.findings.filter((f) => f.rule === "open-redirect").map((f) => f.severity)).toEqual(["high"]);
  });

  it("is in the terminal summary and the Markdown", () => {
    const r = analyzeScan(fakeReport(pages, []));
    expect(formatScanSummary(r)).toContain("[security] Open redirect: a page sends the browser to the URL in its own address");
    const md = formatScanMarkdown(r, {
      url: U,
      startedAt: "2026-09-30T00:00:00.000Z",
      durationMs: 1_000,
      pagesVisited: 3,
      actions: 0,
      files: { baseline: "out/clean-report.json", chaos: {}, perfDir: "out/perf" },
    });
    expect(md).toContain("| 🔴 | security | [Open redirect: a page sends the browser to the URL in its own address](#f1) |");
    expect(md).toContain("`open-redirect` · security · high");
  });
});

describe("analyzeScan: resilience", () => {
  const clean = fakeReport([fakePage(`${U}/`), fakePage(`${U}/list`)], [], {
    errorClusters: [cluster("console", "already there")],
  });

  it("reports errors that appear only under faults; the browser's echo of the fault is in no cluster", () => {
    // The echo itself is tagged `causedByFault` by the crawl and clustered
    // nowhere, so it never reaches this: what a chaos report clusters is the app's.
    const chaos = fakeReport(clean.pages, [], {
      errorClusters: [
        cluster("console", "already there"),
        cluster("network", `${U}/api/items - net::ERR_FAILED`),
        cluster("unhandled-rejection", "SyntaxError: Unexpected token"),
        cluster("console", "render failed"),
      ],
    });
    const abort = fakeReport(clean.pages, [], { errorClusters: [cluster("unhandled-rejection", "SyntaxError: Unexpected token", [`${U}/list`], 2)] });
    const r = analyzeScan(clean, [
      { fault: "status", report: chaos },
      { fault: "abort", report: abort },
    ]);
    expect(r.findings.map((f) => [f.rule, f.severity, f.category])).toEqual([
      ["fault-new-error", "high", "resilience"],
      ["console-error", "medium", "bug"],
      // A console.error: the app caught the failure and logged it.
      ["fault-new-error", "low", "resilience"],
    ]);
    const merged = r.findings[0]!;
    expect(merged.occurrences).toBe(3);
    expect(merged.where).toEqual([`${U}/`, `${U}/list`]);
    expect(merged.evidence[0]).toBe("3× under HTTP 500, network failure; never in the clean crawl");
  });

  // The regex that stood in for the tag dropped every "Failed to load
  // resource" and "status of 5xx" cluster, the app's own included.
  it("reports a real 5xx that only shows under a fault, which is no echo of it", () => {
    const real = cluster("console", "Failed to load resource: the server responded with a status of 502 (Bad Gateway)");
    const chaos = fakeReport(clean.pages, [], { errorClusters: [cluster("console", "already there"), real] });
    const r = analyzeScan(clean, [{ fault: "status", report: chaos }]);
    expect(r.findings.filter((f) => f.rule === "fault-new-error").map((f) => [f.severity, f.title])).toEqual([
      ["low", "Only when an API request fails: console.error: Failed to load resource: the server responded with a status of 502 (Bad Gateway)"],
    ]);
  });

  // The chaos crawls run the scan's invariants too, and a page that shows
  // `undefined` once its API answers 500 was dropped with the other
  // invariant violations.
  it("reports a data-safety violation that appears only under a fault, but not an axe one", () => {
    const data = { ...cluster("invariant-violation", '[data.rendered-garbage] rendered garbage: undefined in "Hello, undefined"'), invariantNames: ["data.rendered-garbage"] };
    const axe = { ...cluster("invariant-violation", "[a11y-axe] color-contrast"), invariantNames: ["a11y-axe"] };
    const chaos = fakeReport(clean.pages, [], { errorClusters: [cluster("console", "already there"), data, axe] });
    const r = analyzeScan(clean, [{ fault: "status", report: chaos }]);
    expect(r.findings.map((f) => [f.rule, f.severity, f.category])).toEqual([
      ["console-error", "medium", "bug"],
      ["fault-new-error", "medium", "resilience"],
    ]);
    expect(r.findings[1]!.title).toBe(
      'Only when an API request fails: Invariant violated: [data.rendered-garbage] rendered garbage: undefined in "Hello, undefined"',
    );
    // Nothing threw: the hint is about what the page rendered, not a throw.
    expect(r.findings[1]!.hint).toContain("renders what the failed response left");
    expect(r.findings[1]!.hint).not.toContain("throwing");
    // In the clean crawl too: the bug finding has it, not resilience.
    const both = analyzeScan({ ...clean, errorClusters: [...clean.errorClusters, data] }, [{ fault: "status", report: chaos }]);
    expect(both.findings.map((f) => f.rule)).not.toContain("fault-new-error");
  });

  it("reports pages that load clean but break under faults", () => {
    const chaos = fakeReport([fakePage(`${U}/`), fakePage(`${U}/list`, undefined, { status: "timeout" })], []);
    const f = analyzeScan(clean, [{ fault: "hang", report: chaos }]).findings.find((x) => x.rule === "fault-page-broken")!;
    expect(f.where).toEqual([`${U}/list`]);
    expect(f.evidence).toEqual([`${U}/list: timeout under no response (loaded in the clean crawl)`]);
  });

  it("flags steps that waited out the hung request, not ones with a timeout or slow anyway", () => {
    const hangSpan = (key: string, o: { durationMs: number; settledMs?: number; capped?: boolean; unfinished?: boolean }) =>
      span(key, (s) => {
        s.durationMs = o.durationMs;
        s.capped = o.capped ?? false;
        s.faults = [SCAN_FAULT_NAMES.hang];
        if (o.settledMs !== undefined) s.network.settledMs = o.settledMs;
        if (o.unfinished) s.network.settledUnfinished = true;
      });
    const cleanRun = fakeReport(
      [fakePage(`${U}/`, span("/ :: load", (s) => (s.durationMs = 200)))],
      [
        fakeAction(span("/ :: click #save", (s) => (s.durationMs = 50))),
        fakeAction(span("/ :: click #ok", (s) => (s.durationMs = 50))),
        fakeAction(span("/ :: click #slow", (s) => (s.durationMs = 6000))),
      ],
    );
    const hang = fakeReport(
      [fakePage(`${U}/`, hangSpan("/ :: load", { durationMs: 8100 }))],
      [
        // The action's settle gave up at its cap with the request still open.
        fakeAction(hangSpan("/ :: click #save", { durationMs: 2000, capped: true, unfinished: true })),
        // Aborted by the app's own timeout after 1 s.
        fakeAction(hangSpan("/ :: click #ok", { durationMs: 40, settledMs: 1000 })),
        // Slow in the clean crawl too: not the hang's doing.
        fakeAction(hangSpan("/ :: click #slow", { durationMs: 8000 })),
        // Not under the hang at all.
        fakeAction(span("/ :: click #other", (s) => (s.durationMs = 9000))),
      ],
    );
    const runs = [{ fault: "hang" as const, report: hang }];
    const f = analyzeScan(cleanRun, runs, { hangReleaseMs: 8000 }).findings.find((x) => x.rule === "no-request-timeout")!;
    expect(f.where).toEqual(["/ :: load", "/ :: click #save"]);
    expect(f.patterns).toEqual(["hang-no-timeout"]);
    expect(f.evidence[1]).toMatch(/still waiting on the request/);
    expect(analyzeScan(cleanRun, runs).findings.some((x) => x.rule === "no-request-timeout")).toBe(false);
  });

  it("flags a step whose requests multiply under a fault (retry storm)", () => {
    const withRequests = (n: number) => span("/ :: load", (s) => (s.network.requestCount = n));
    const cleanRun = fakeReport([fakePage(`${U}/`, withRequests(3))], []);
    const storm = fakeReport([fakePage(`${U}/`, withRequests(40))], []);
    const mild = fakeReport([fakePage(`${U}/`, withRequests(9))], []);
    const f = analyzeScan(cleanRun, [
      { fault: "abort", report: mild },
      { fault: "status", report: storm },
    ]).findings.find((x) => x.rule === "fault-request-storm")!;
    expect(f.evidence).toEqual(["/ :: load: 40 requests under HTTP 500 (clean 3)"]);
    expect(analyzeScan(cleanRun, [{ fault: "abort", report: mild }]).findings).toEqual([]);
  });
});

describe("analyzeScan: perf", () => {
  it("grades Web Vitals by document against the good / poor bounds", () => {
    const r = analyzeScan(
      fakeReport(
        [
          fakePage(`${U}/`, undefined, { perfPage: perfPage({ vitals: { LCP: vital(4500), CLS: vital(0.05) } }) }),
          fakePage(`${U}/b`, undefined, {
            perfPage: perfPage({
              vitals: {},
              documents: [
                { url: `${U}/b`, timeOrigin: 0, vitals: { LCP: vital(2600) } },
                { url: `${U}/c`, timeOrigin: 1, vitals: { CLS: vital(0.12) } },
              ],
            }),
          }),
        ],
        [],
      ),
    );
    const lcp = r.findings.find((f) => f.rule === "vital-lcp")!;
    expect(lcp.severity).toBe("high");
    expect(lcp.where).toEqual([`${U}/`, `${U}/b`]);
    expect(lcp.patterns).toContain("late-discovered-lcp");
    const cls = r.findings.find((f) => f.rule === "vital-cls")!;
    expect([cls.severity, cls.where]).toEqual(["low", [`${U}/c`]]);
  });

  it("keeps the worst span per perfKey and grades by the poor bound", () => {
    const r = analyzeScan(
      fakeReport(
        [fakePage(`${U}/`, span("/ :: load", (s) => (s.cpu.blockingMs = 60)))],
        [
          fakeAction(span("/ :: click #a", (s) => (s.cpu.blockingMs = 120))),
          fakeAction(span("/ :: click #a", (s) => (s.cpu.blockingMs = 250))),
          fakeAction(span("/ :: click #b", (s) => (s.cpu.blockingMs = 10))),
        ],
      ),
    );
    const f = r.findings.find((x) => x.rule === "span-blocking")!;
    expect(f.severity).toBe("high");
    expect(f.where).toEqual(["/ :: click #a", "/ :: load"]);
    expect(f.evidence[0]).toMatch(/^\/ :: click #a: 250ms blocking/);
  });

  it("names the chain fix that saves the most, on loads and actions alike", () => {
    const wf = (kind: string, ms: number, site: string) => ({
      criticalMs: 400,
      depth: 5,
      path: [],
      advice: [
        { kind, urls: [`${U}/api/a`, `${U}/api/b`], site, estimatedMs: ms },
        { kind: "preload", urls: [`${U}/x.css`], estimatedMs: 20 },
      ],
    });
    const r = analyzeScan(
      fakeReport(
        [fakePage(`${U}/`, span("/ :: load", (s) => ((s.network as { waterfall?: unknown }).waterfall = wf("parallelize", 350, "load  /:2"))))],
        [
          fakeAction(span("/ :: click #open", (s) => ((s.network as { waterfall?: unknown }).waterfall = wf("start-with-import", 150, "render  /js/r.js:3")))),
          fakeAction(span("/ :: click #quick", (s) => ((s.network as { waterfall?: unknown }).waterfall = wf("parallelize", 40, "go  /:9")))),
        ],
      ),
    );
    const f = r.findings.find((x) => x.rule === "shortenable-chain")!;
    expect(f.severity).toBe("high");
    expect(f.where).toEqual(["/ :: load", "/ :: click #open"]);
    expect(f.evidence).toEqual([
      "/ :: load: parallelize 2 requests at load  /:2, about 350ms sooner",
      "/ :: click #open: start-with-import 2 requests at render  /js/r.js:3, about 150ms sooner",
    ]);
  });

  it("marks a serial chain whose later URL uses an earlier answer as dependent, and leaves an unread one unmarked", () => {
    const wf = (dependent: boolean) => ({
      criticalMs: 400,
      depth: 4,
      path: [],
      advice: [{ kind: "serial-chain", urls: [`${U}/api/a`, `${U}/api/b`], site: "load  /:2-3", ...(dependent ? { dependent: true } : {}), estimatedMs: 200 }],
    });
    const r = analyzeScan(
      fakeReport(
        [fakePage(`${U}/`, span("/ :: load", (s) => ((s.network as { waterfall?: unknown }).waterfall = wf(true))))],
        [fakeAction(span("/ :: click #b", (s) => ((s.network as { waterfall?: unknown }).waterfall = wf(false))))],
      ),
    );
    expect(r.findings.find((x) => x.rule === "shortenable-chain")!.evidence).toEqual([
      "/ :: load: serial-chain (dependent) 2 requests at load  /:2-3, about 200ms sooner",
      "/ :: click #b: serial-chain 2 requests at load  /:2-3, about 200ms sooner",
    ]);
  });

  it("counts requests only on actions for chatty-action, and waves only on loads", () => {
    const r = analyzeScan(
      fakeReport(
        [fakePage(`${U}/`, span("/ :: load", (s) => ((s.network.requestCount = 90), (s.network.waves = 5))))],
        // The action has waves too: only the load's count for request-waterfall.
        [fakeAction(span("/ :: input #q", (s) => ((s.network.requestCount = 20), (s.network.waves = 5))))],
      ),
    );
    expect(r.findings.find((f) => f.rule === "chatty-action")!.where).toEqual(["/ :: input #q"]);
    expect(r.findings.find((f) => f.rule === "request-waterfall")!.where).toEqual(["/ :: load"]);
  });

  // A page that polls keeps a request in every step: 20 in each 2 s capped
  // action at a 100 ms poll, and one waterfall wave per poll on its load.
  // lightbringer marks the poll's requests (`backgroundRequests`,
  // `foregroundWaves`, `polled`); the step is graded on the rest.
  it("does not grade a background poll's requests as the step's", () => {
    const poll = (n: number) =>
      Array.from({ length: n }, () => fakeRequest(`${U}/api/status`, { durationMs: 2, polled: true }));
    const load = span("/ :: load", (s) => {
      s.capped = true;
      s.network.requestCount = 54;
      s.network.waves = 54;
      s.network.foregroundWaves = 1;
    });
    const noop = span("/ :: click #noop", (s) => {
      s.capped = true;
      s.network.requestCount = 20;
      s.network.backgroundRequests = 20;
      s.network.requests = poll(20);
    });
    expect(analyzeScan(fakeReport([fakePage(`${U}/`, load)], [fakeAction(noop)])).findings).toEqual([]);
  });

  it("still grades a chatty action and a load's waterfall on a page that polls", () => {
    const load = span("/ :: load", (s) => {
      s.capped = true;
      s.network.waves = 57;
      s.network.foregroundWaves = 7;
    });
    const chat = span("/ :: click #chat", (s) => {
      s.capped = true;
      s.network.requestCount = 61;
      s.network.backgroundRequests = 21;
    });
    const r = analyzeScan(fakeReport([fakePage(`${U}/`, load)], [fakeAction(chat)]));
    const chatty = r.findings.find((f) => f.rule === "chatty-action")!;
    expect(chatty.severity).toBe("high");
    expect(chatty.evidence[0]).toMatch(/^\/ :: click #chat: 40 requests, .* \(plus 21 to endpoints already polling before it\)$/);
    const waterfall = r.findings.find((f) => f.rule === "request-waterfall")!;
    expect(waterfall.severity).toBe("high");
    expect(waterfall.evidence[0]).toBe("/ :: load: 7 serial request waves (57 with the requests of endpoints polled around it)");
  });

  it("still finds a duplicate the step made itself on a page that polls", () => {
    const save = span("/ :: click #save", (s) => {
      s.capped = true;
      s.network.requestCount = 23;
      s.network.backgroundRequests = 20;
      s.network.requests = [
        ...Array.from({ length: 20 }, () => fakeRequest(`${U}/api/status`, { polled: true })),
        ...Array.from({ length: 3 }, () => fakeRequest(`${U}/api/save`)),
      ];
    });
    const r = analyzeScan(fakeReport([], [fakeAction(save)]));
    expect(r.findings.find((f) => f.rule === "duplicate-request")!.evidence).toEqual([`/ :: click #save: ${U}/api/save requested 3×`]);
    // Its 3 own requests are not a chatty action either.
    expect(rules(r)).not.toContain("chatty-action");
  });

  it("grades a step that settled on its own exactly as before", () => {
    // No poll around them: lightbringer leaves the new fields out.
    const load = span("/ :: load", (s) => (s.network.waves = 5));
    const more = span("/ :: click #more", (s) => (s.network.requestCount = 20));
    const r = analyzeScan(fakeReport([fakePage(`${U}/`, load)], [fakeAction(more)]));
    expect(r.findings.find((f) => f.rule === "chatty-action")!.evidence).toEqual(["/ :: click #more: 20 requests, 0 KB"]);
    expect(r.findings.find((f) => f.rule === "request-waterfall")!.evidence).toEqual(["/ :: load: 5 serial request waves"]);
  });

  it("reads layout, style, DOM size, frames and slow requests off spans", () => {
    const s = span("/ :: click #go", (x) => {
      x.render.layoutCount = SCAN_THRESHOLDS.layoutCount.warn;
      x.render.recalcStyleMs = SCAN_THRESHOLDS.recalcStyleMs.poor;
      x.memory = { ...x.memory, domNodes: SCAN_THRESHOLDS.domNodes.warn };
      x.frames = { count: 60, droppedFrames: 12, longestFrameMs: 120, fps: 40 };
      x.network.requests = [
        { url: `${U}/api/big?page=1`, type: "Fetch", startOffsetMs: 0, durationMs: 3500, kb: 900, thirdParty: false },
      ];
    });
    const r = analyzeScan(fakeReport([fakePage(`${U}/`)], [fakeAction(s)]));
    expect(rules(r).sort()).toEqual(["dom-size", "dropped-frames", "heavy-resource", "slow-request", "span-layout", "span-style"]);
    expect(r.findings.find((f) => f.rule === "span-style")!.severity).toBe("high");
    expect(r.findings.find((f) => f.rule === "slow-request")!.where).toEqual([`${U}/api/big`]);
  });

  it("reports page weight, render-blocking resources, images and compression", () => {
    const page = fakePage(`${U}/`, undefined, {
      perfPage: perfPage({
        network: { totalRequests: 50, totalEncodedKB: 5000, fromCacheCount: 0, thirdParty: { requestCount: 31, encodedKB: 900 } },
        renderBlocking: { stylesheets: 1, scripts: 2, urls: ["/a.css", "/b.js", "/c.js"] },
        media: {
          imageCount: 3,
          imageKB: 2000,
          oversizedCount: 1,
          oversized: [{ url: "/hero.jpg", overFetch: 9, kb: 1500 }],
          uncompressedCount: 1,
          uncompressed: [{ url: "/app.js", kb: 400, ratio: 1 }],
        },
      }),
    });
    const r = analyzeScan(fakeReport([page], []));
    expect(rules(r).sort()).toEqual(["oversized-image", "page-weight", "render-blocking", "third-party-heavy", "uncompressed-text"]);
    expect(r.findings.find((f) => f.rule === "page-weight")!.severity).toBe("high");
  });

  it("reports leaks, pages that never idle, and unused JS", () => {
    const r = analyzeScan(
      fakeReport([fakePage(`${U}/`, undefined, { settleCapped: 2 })], [], {
        perf: {
          vitals: {},
          slowestActions: [],
          hotInitiators: [],
          thirdParty: [],
          totals: { spans: 0, pages: 0 },
          trends: [
            { name: "/ :: click #open", count: 4, metric: "domNodes", values: [100, 600, 1100, 1600], growth: 1500, perStep: 500, monotonic: true, leak: true },
            { name: "/ :: click #x", count: 4, metric: "domNodes", values: [1, 2, 1, 2], growth: 1, perStep: 0.3, monotonic: false, leak: false },
          ],
          coverage: {
            js: { totalBytes: 800 * 1024, usedBytes: 100 * 1024, usedPct: 12.5, lowUsage: [{ url: "/vendor.js", totalBytes: 700 * 1024, usedBytes: 20 * 1024, usedPct: 2.9 }] },
            css: { totalBytes: 0, usedBytes: 0, lowUsage: [] },
          },
        },
      }),
    );
    expect(rules(r)).toEqual(["memory-leak", "unused-js", "never-idle"]);
    expect(r.findings[0]!.where).toEqual(["/ :: click #open"]);
    expect(r.findings[1]!.severity).toBe("medium");
  });

  it("finds duplicate requests, per-item fan-out and heavy responses in a step's requests", () => {
    const req = (url: string, o: { type?: string; kb?: number } = {}) => fakeRequest(url, { durationMs: 10, ...o });
    const load = span("/ :: load", (s) => {
      s.network.requests = [
        req(`${U}/api/user`),
        req(`${U}/api/user`),
        req(`${U}/api/user`),
        ...[1, 2, 3, 4, 5, 6].map((i) => req(`${U}/api/posts/${i}/author`)),
        req(`${U}/font.ttf`, { type: "Font", kb: 1100 }),
      ];
    });
    const r = analyzeScan(fakeReport([fakePage(`${U}/`, load)], []));
    expect(r.findings.find((f) => f.rule === "duplicate-request")!.evidence).toEqual([`/ :: load: ${U}/api/user requested 3×`]);
    expect(r.findings.find((f) => f.rule === "per-item-requests")!.evidence).toEqual([`/ :: load: 6 requests to ${U}/api/posts/:id/author`]);
    expect(r.findings.find((f) => f.rule === "heavy-resource")!.where).toEqual([`${U}/font.ttf`]);
  });

  it("finds static files downloaded again on several page loads, not cached ones", () => {
    const load = (path: string, kb: number) =>
      span(`${path} :: load`, (s) => {
        s.network.requests = [
          { url: `${U}/app.js?v=${path}`, type: "Script", startOffsetMs: 0, durationMs: 5, kb, thirdParty: false },
          { url: `${U}/cached.css`, type: "Stylesheet", startOffsetMs: 0, durationMs: 1, kb: 0, thirdParty: false },
        ];
      });
    const pages = ["/a", "/b", "/c"].map((p) => fakePage(`${U}${p}`, load(p, 90)));
    const f = analyzeScan(fakeReport(pages, [])).findings.find((x) => x.rule === "repeat-download")!;
    expect(f.where).toEqual([`${U}/app.js`]);
    expect(f.evidence).toEqual([`${U}/app.js: downloaded again on 3 page loads (90 KB)`]);
  });

  it("reads slow actions, listeners and heap growth; renders-blocking needs a script or 3 stylesheets", () => {
    const click = span("/ :: click #sync", (s) => {
      s.durationMs = 30;
      s.network.settledMs = 780;
      s.memory = { ...s.memory, jsEventListeners: 2500, jsHeapDeltaMB: 12, jsHeapUsedMB: 40 };
    });
    const two = fakePage(`${U}/`, undefined, { perfPage: perfPage({ renderBlocking: { stylesheets: 2, scripts: 0, urls: ["/a.css", "/b.css"] } }) });
    const r = analyzeScan(fakeReport([two], [fakeAction(click)]));
    expect(rules(r).sort()).toEqual(["heap-growth", "many-listeners", "slow-action"]);
    expect(r.findings.find((f) => f.rule === "slow-action")!.evidence).toEqual(["/ :: click #sync: 780ms until its work finished (span 30ms)"]);
    expect(r.findings.find((f) => f.rule === "many-listeners")!.severity).toBe("high");
  });

  it("grades third-party weight by bytes as well as requests", () => {
    const page = fakePage(`${U}/`, undefined, {
      perfPage: perfPage({ network: { totalRequests: 20, totalEncodedKB: 900, fromCacheCount: 0, thirdParty: { requestCount: 12, encodedKB: 800 } } }),
    });
    const f = analyzeScan(fakeReport([page], [])).findings.find((x) => x.rule === "third-party-heavy")!;
    expect([f.severity, f.patterns]).toEqual(["medium", [...RULE_PATTERNS["third-party-heavy"]!]]);
  });

  it("caps where to SCAN_WHERE_CAP but counts every occurrence", () => {
    const pages = Array.from({ length: 8 }, (_, i) =>
      fakePage(`${U}/p${i}`, undefined, { perfPage: perfPage({ vitals: { TTFB: vital(900 + i) } }) }),
    );
    const f = analyzeScan(fakeReport(pages, [])).findings[0]!;
    expect(f.rule).toBe("vital-ttfb");
    expect(f.where).toHaveLength(SCAN_WHERE_CAP);
    expect(f.where[0]).toBe(`${U}/p7`);
    expect(f.occurrences).toBe(8);
  });

  it("finds nothing on a clean, fast crawl", () => {
    const r = analyzeScan(
      fakeReport([fakePage(`${U}/`, fakeSpan("/ :: load"), { perfPage: perfPage({ vitals: { LCP: vital(800) } }) })], [fakeAction(fakeSpan("/ :: click #a"))]),
    );
    expect(r.findings).toEqual([]);
  });
});

describe("analyzeScan: network advice", () => {
  const advice = (o: Partial<NetworkAdvice> & Pick<NetworkAdvice, "kind">): NetworkAdvice => ({
    origin: "https://cdn.test",
    requestCount: 1,
    ms: 0,
    kb: 0,
    urls: ["https://cdn.test/a.js"],
    ...o,
  });
  const pageWith = (url: string, a: NetworkAdvice[]) =>
    fakePage(url, undefined, {
      perfPage: perfPage({ network: { totalRequests: 5, totalEncodedKB: 100, fromCacheCount: 0, advice: a } }),
    });
  const finding = (pages: ReturnType<typeof pageWith>[], rule: string) =>
    analyzeScan(fakeReport(pages, [])).findings.find((f) => f.rule === rule);

  it("turns each kind of advice into its own rule, located by origin", () => {
    const r = analyzeScan(
      fakeReport(
        [
          pageWith(`${U}/`, [
            advice({ kind: "preconnect", origin: "https://fonts.test", ms: 180 }),
            advice({ kind: "http2", origin: "https://old.test", requestCount: 12, ms: 400 }),
            advice({ kind: "cache-policy", requestCount: 3, kb: 300 }),
            advice({ kind: "compression", requestCount: 2, kb: 120 }),
            advice({ kind: "redirect", ms: 150, urls: ["http://cdn.test/a.js"] }),
            advice({ kind: "server-wait", origin: "https://api.test", ms: 900 }),
            advice({ kind: "lcp-priority", kb: 200, urls: ["https://cdn.test/hero.jpg"] }),
          ]),
        ],
        [],
      ),
    );
    expect(rules(r).sort()).toEqual(
      ["http1-origin", "lcp-low-priority", "missing-preconnect", "redirect-hop", "slow-server-response", "uncompressed-response", "weak-cache-policy"],
    );
    const pre = r.findings.find((f) => f.rule === "missing-preconnect")!;
    expect(pre.where).toEqual(["https://fonts.test"]);
    expect(pre.evidence[0]).toContain("180ms");
    expect(r.findings.every((f) => f.category === "perf")).toBe(true);
  });

  it("counts an origin once across pages, by its worst page, with the urls of every page", () => {
    const f = finding(
      [
        pageWith(`${U}/`, [advice({ kind: "server-wait", origin: "https://api.test", ms: 600, urls: ["https://api.test/a"] })]),
        pageWith(`${U}/b`, [advice({ kind: "server-wait", origin: "https://api.test", ms: 2000, urls: ["https://api.test/b"] })]),
      ],
      "slow-server-response",
    )!;
    expect(f.where).toEqual(["https://api.test"]);
    expect(f.occurrences).toBe(1);
    expect(f.evidence).toHaveLength(1);
    expect(f.evidence[0]).toContain("2000ms");
    expect(f.evidence[0]).toContain("https://api.test/b");
    expect(f.evidence[0]).toContain("https://api.test/a");
  });

  it("grades by the measured cost: past the poor bound is high", () => {
    const t = SCAN_THRESHOLDS.networkAdvice["slow-server-response"];
    const at = (ms: number) =>
      finding([pageWith(`${U}/`, [advice({ kind: "server-wait", ms })])], "slow-server-response")!.severity;
    expect(at(t.poor - 1)).toBe("medium");
    expect(at(t.poor)).toBe("high");
  });

  it("names the catalog patterns that show the signal", () => {
    const f = finding([pageWith(`${U}/`, [advice({ kind: "cache-policy", kb: 300 })])], "weak-cache-policy")!;
    expect(f.patterns).toEqual([...RULE_PATTERNS["weak-cache-policy"]!]);
  });
});

describe("analyzeScan: false positives seen on real sites", () => {
  it("leaves the scan's own network failures out of findings and notes them once", () => {
    const report = fakeReport([fakePage(`${U}/`)], [], {
      errorClusters: [
        cluster("network", "https://logx.optimizely.com/v1/events - net::ERR_TUNNEL_CONNECTION_FAILED", [`${U}/`], 40),
        cluster("console", "Failed to load resource: net::ERR_TUNNEL_CONNECTION_FAILED", [`${U}/`], 40),
        cluster("network", "https://www.youtube.com/embed/x - net::ERR_BLOCKED_BY_CLIENT", [`${U}/`], 2),
        cluster("network", "https://www.google-analytics.com/g/collect?v=2 - net::ERR_ABORTED", [`${U}/`], 1),
        cluster("exception", "TypeError: real bug"),
      ],
    });
    const r = analyzeScan(report, [{ fault: "status", report }]);
    expect(rules(r)).toEqual(["js-exception"]);
    expect(r.environment).toEqual([
      { code: "net::ERR_TUNNEL_CONNECTION_FAILED", reason: expect.stringContaining("proxy"), count: 80, hosts: ["logx.optimizely.com"] },
      { code: "net::ERR_BLOCKED_BY_CLIENT", reason: expect.stringContaining("guard"), count: 2, hosts: ["www.youtube.com"] },
      { code: "net::ERR_ABORTED", reason: expect.stringContaining("cancelled"), count: 1, hosts: ["www.google-analytics.com"] },
    ]);
  });

  it("notes an untrusted certificate issuer and undecodable media, and flags knock-on fetch errors", () => {
    const pg = `${U}/playground`;
    const report = fakeReport([fakePage(pg), fakePage(`${U}/`)], [], {
      errorClusters: [
        cluster("network", "https://registry.npmjs.org/svelte.tgz - net::ERR_CERT_AUTHORITY_INVALID", [pg], 4),
        cluster("unhandled-rejection", "NotSupportedError: The element has no supported sources.", [`${U}/`]),
        cluster("exception", "TypeError: Failed to fetch", [pg], 10),
        cluster("exception", "TypeError: Failed to fetch", [`${U}/`], 1),
      ].map((c, i) => (i === 3 ? { ...c, key: "exception|other" } : c)),
    });
    const r = analyzeScan(report);
    expect(r.environment.map((e) => [e.code, e.count])).toEqual([
      ["net::ERR_CERT_AUTHORITY_INVALID", 4],
      ["media: no supported source", 1],
    ]);
    const [onEnvPage, elsewhere] = r.findings;
    expect([onEnvPage!.rule, onEnvPage!.where]).toEqual(["js-exception", [pg]]);
    expect(onEnvPage!.evidence.at(-1)).toMatch(/knock-on effect/);
    expect(elsewhere!.evidence.some((e) => /knock-on/.test(e))).toBe(false);
  });

  it("does not call a step that never requested the endpoint when it worked a retry storm", () => {
    const withRequests = (n: number) =>
      span("/ :: load", (s) => {
        s.network.requestCount = n;
        s.network.requests = Array.from({ length: n }, () => ({ url: `${U}/api/x`, type: "Fetch", startOffsetMs: 0, durationMs: 1, kb: 1, thirdParty: false }));
      });
    const cleanRun = fakeReport([fakePage(`${U}/`, withRequests(0))], []);
    const hangRun = fakeReport([fakePage(`${U}/`, withRequests(12))], []);
    expect(analyzeScan(cleanRun, [{ fault: "hang", report: hangRun }], { endpointPattern: "/api/x" }).findings).toEqual([]);
  });

  it("caps revalidation-only repeat downloads at medium and leaves third-party files out", () => {
    const load = (path: string, q: { url: string; kb: number; thirdParty?: boolean }) =>
      span(`${path} :: load`, (s) => {
        s.network.requests = [{ url: q.url, type: "Stylesheet", startOffsetMs: 0, durationMs: 5, kb: q.kb, thirdParty: q.thirdParty ?? false }];
      });
    const paths = Array.from({ length: 12 }, (_, i) => `/p${i}`);
    const reval = analyzeScan(fakeReport(paths.map((p) => fakePage(`${U}${p}`, load(p, { url: `${U}/main.css`, kb: 0.3 }))), []));
    expect(reval.findings.map((f) => [f.rule, f.severity])).toEqual([["repeat-download", "medium"]]);
    const full = analyzeScan(fakeReport(paths.map((p) => fakePage(`${U}${p}`, load(p, { url: `${U}/main.css`, kb: 40 }))), []));
    expect(full.findings.map((f) => [f.rule, f.severity])).toEqual([["repeat-download", "high"]]);
    // Downloaded once, then a 304 on every later page (htmx.org's
    // max-age=0, must-revalidate): revalidations, not re-downloads.
    const once = analyzeScan(
      fakeReport(paths.map((p, i) => fakePage(`${U}${p}`, load(p, { url: `${U}/bars.png`, kb: i === 0 ? 9.3 : 0.4 }))), []),
    );
    expect(once.findings.map((f) => [f.rule, f.severity])).toEqual([["repeat-download", "medium"]]);
    expect(once.findings[0]!.evidence).toEqual([
      `${U}/bars.png: downloaded once (9.3 KB), then revalidated (not reused from cache) on 11 page loads`,
    ]);
    const ads = paths.map((p) => fakePage(`${U}${p}`, load(p, { url: "https://ads.example/consent.js", kb: 70, thirdParty: true })));
    expect(analyzeScan(fakeReport(ads, [])).findings).toEqual([]);
  });

  it("leaves the crawler's own navigation errors to the page rules", () => {
    const goto = cluster("navigation", "page.goto: Timeout 30000ms exceeded.", [`${U}/slow`]);
    const clean = fakeReport([fakePage(`${U}/slow`)], []);
    const chaos = fakeReport([fakePage(`${U}/slow`, undefined, { status: "timeout" })], [], { errorClusters: [goto] });
    expect(rules(analyzeScan(chaos))).toEqual(["page-load-failed"]);
    expect(rules(analyzeScan(clean, [{ fault: "hang", report: chaos }]))).toEqual(["fault-page-broken"]);
  });

  // `analyzeScan` reads reports already on disk, and an older version
  // recorded the same failure as an `exception` with the call log in it.
  it("leaves an older report's page.goto exceptions to the page rules too", () => {
    const old = cluster(
      "exception",
      `page.goto: net::ERR_EMPTY_RESPONSE at ${U}/reset\nCall log:\n\x1b[2m  - navigating to "${U}/reset"\x1b[22m\n`,
      [`${U}/reset`],
    );
    const report = fakeReport([fakePage(`${U}/`), fakePage(`${U}/reset`, undefined, { status: "error" })], [], {
      errorClusters: [old, cluster("exception", "boom 12345")],
    });
    expect(analyzeScan(report).findings.map((f) => [f.rule, f.title])).toEqual([
      ["js-exception", "Uncaught exception: boom 12345"],
      ["page-load-failed", "Pages that did not load"],
    ]);
  });

  // A crashed page has status "error", but it loaded: it was listed as a
  // page that did not load, with a navigation hint, beside its crash.
  it("reports a crashed page as a crash only, not as a page that did not load", () => {
    const crash = { type: "crash" as const, message: "renderer crashed", url: `${U}/a`, timestamp: 0 };
    const report = fakeReport([fakePage(`${U}/`), fakePage(`${U}/a`, undefined, { status: "error", errors: [crash] })], [], {
      errorClusters: [cluster("crash", "renderer crashed", [`${U}/a`])],
    });
    expect(rules(analyzeScan(report))).toEqual(["page-crash"]);
  });

  it("does not blame a fault for a page whose measured load it never touched", () => {
    const clean = fakeReport([fakePage(`${U}/doc`)], []);
    const untouched = fakeReport([fakePage(`${U}/doc`, fakeSpan("/doc :: load"), { status: "timeout" })], []);
    expect(analyzeScan(clean, [{ fault: "hang", report: untouched }]).findings).toEqual([]);
    const hit = fakeReport([fakePage(`${U}/doc`, fakeSpan("/doc :: load", { faults: [SCAN_FAULT_NAMES.hang] }), { status: "timeout" })], []);
    expect(rules(analyzeScan(clean, [{ fault: "hang", report: hit }]))).toEqual(["fault-page-broken"]);
  });

  it("counts only requests to the failing endpoints as a retry storm, not a full-page fallback", () => {
    const withRequests = (urls: string[]) =>
      span("/a :: click #nav", (s) => {
        s.network.requestCount = urls.length;
        s.network.requests = urls.map((url) => ({ url, type: "Fetch", startOffsetMs: 0, durationMs: 1, kb: 1, thirdParty: false }));
      });
    const api = `${U}/api/data.json`;
    const cleanRun = fakeReport([], [fakeAction(withRequests([api]))]);
    // The router gave up on the data request and loaded the page in full.
    const fallback = fakeReport([], [fakeAction(withRequests([api, ...Array.from({ length: 19 }, (_, i) => `${U}/chunk${i}.js`)]))]);
    const storm = fakeReport([], [fakeAction(withRequests(Array.from({ length: 15 }, () => api)))]);
    const endpointPattern = "^http://localhost:3000/api/data\\.json$";
    expect(analyzeScan(cleanRun, [{ fault: "status", report: fallback }], { endpointPattern }).findings).toEqual([]);
    const f = analyzeScan(cleanRun, [{ fault: "status", report: storm }], { endpointPattern }).findings[0]!;
    expect([f.rule, f.evidence]).toEqual(["fault-request-storm", ["/a :: click #nav: 15 requests to the failing endpoints under HTTP 500 (clean 1)"]]);
  });

  it("does not count a load waiting on a request it started after its content painted", () => {
    const hungLoad = (startOffsetMs: number) =>
      span("/ :: load", (s) => {
        s.durationMs = 8100;
        s.faults = [SCAN_FAULT_NAMES.hang];
        s.network.requests = [{ url: `${U}/api/prefetch`, type: "Fetch", startOffsetMs, durationMs: 8000, kb: 0, thirdParty: false }];
      });
    const cleanRun = fakeReport([fakePage(`${U}/`, span("/ :: load", (s) => (s.durationMs = 900)))], []);
    const hangRun = (startOffsetMs: number) =>
      fakeReport([fakePage(`${U}/`, hungLoad(startOffsetMs), { perfPage: perfPage({ vitals: { LCP: vital(700) } }) })], []);
    const opts = { hangReleaseMs: 8000, endpointPattern: "/api/" };
    // Started at 1.5 s, after the 0.7 s LCP: a prefetch; the page was up.
    expect(analyzeScan(cleanRun, [{ fault: "hang", report: hangRun(1500) }], opts).findings).toEqual([]);
    // Started at 50 ms, before anything painted: the page was waiting on it.
    expect(rules(analyzeScan(cleanRun, [{ fault: "hang", report: hangRun(50) }], opts))).toEqual(["no-request-timeout"]);
    // No LCP reported: the first paint stands in for it.
    const fcpOnly = fakeReport([fakePage(`${U}/`, hungLoad(1500), { perfPage: perfPage({ vitals: { FCP: vital(600) } }) })], []);
    expect(analyzeScan(cleanRun, [{ fault: "hang", report: fcpOnly }], opts).findings).toEqual([]);
  });

  it("does not grade a client-side route change as a chatty action or its heap as growth", () => {
    const route = span("/ :: click a#docs", (s) => {
      s.network.requestCount = 30;
      s.memory = { ...s.memory, jsHeapDeltaMB: 20 };
    });
    const stay = span("/ :: click #more", (s) => (s.network.requestCount = 30));
    const r = analyzeScan(fakeReport([], [{ ...fakeAction(route), urlChanged: true }, fakeAction(stay)]));
    expect(r.findings.map((f) => [f.rule, f.where])).toEqual([["chatty-action", ["/ :: click #more"]]]);
  });

  it("does not grade a click that navigated as a chatty or slow action", () => {
    const nav = span("/ :: click a#next", (s) => {
      s.navigations = 1;
      s.durationMs = 2600;
      s.network.requestCount = 40;
    });
    const capped = span("/ :: scroll", (s) => {
      s.capped = true;
      s.durationMs = 2000;
    });
    expect(analyzeScan(fakeReport([], [fakeAction(nav), fakeAction(capped)])).findings).toEqual([]);
  });

  it("ignores repeated third-party beacons and cache hits as duplicates", () => {
    const req = (url: string, o: { kb?: number; thirdParty?: boolean } = {}) => fakeRequest(url, { type: "XHR", ...o });
    const s = span("/ :: click #go", (x) => {
      x.network.requests = [
        req("https://log.tracker.example/event?a=1", { thirdParty: true }),
        req("https://log.tracker.example/event?a=1", { thirdParty: true }),
        req(`${U}/api/me`),
        req(`${U}/api/me`, { kb: 0 }),
      ];
    });
    expect(analyzeScan(fakeReport([], [fakeAction(s)])).findings).toEqual([]);
  });

  it("tells files on one image-service path apart when they are revalidated", () => {
    const load = (path: string, img: string) =>
      span(`${path} :: load`, (s) => {
        s.network.requests = [
          { url: `${U}/_next/image?url=${img}`, type: "Image", startOffsetMs: 0, durationMs: 5, kb: 0.2, thirdParty: false },
        ];
      });
    const distinct = ["/a", "/b", "/c"].map((p, i) => fakePage(`${U}${p}`, load(p, `img${i}.png`)));
    expect(analyzeScan(fakeReport(distinct, [])).findings).toEqual([]);
    const same = ["/a", "/b", "/c"].map((p) => fakePage(`${U}${p}`, load(p, "logo.png")));
    const f = analyzeScan(fakeReport(same, [])).findings[0]!;
    expect(f.evidence).toEqual([`${U}/_next/image?url=logo.png: revalidated (not reused from cache) on 3 page loads (0.2 KB)`]);
  });
});

describe("analyzeScan: false positives seen on a third round of sites", () => {
  it("rates a 401 / 403 resource error low, and a third-party script's rejection medium", () => {
    const ad = {
      ...cluster("unhandled-rejection", "No ad placements found.", [`${U}/`, `${U}/jobs`], 22),
      sample: {
        type: "unhandled-rejection" as const,
        message: "No ad placements found.",
        timestamp: 0,
        stack: "Error: No ad placements found.\n    at w (https://media.ethicalads.io/media/client/v1.4.0/ethicalads.min.js:1:11867)",
      },
    };
    const own = cluster("unhandled-rejection", "TypeError: x is undefined");
    const r = analyzeScan(
      fakeReport([fakePage(`${U}/`, undefined, { links: [`${U}/jobs`] }), fakePage(`${U}/jobs`)], [], {
        errorClusters: [cluster("console", "Failed to load resource: the server responded with a status of 401 (Unauthorized)"), ad, own],
      }),
    );
    expect(r.findings.map((f) => [f.title.slice(0, 40), f.severity])).toEqual([
      ["Unhandled promise rejection: TypeError: ", "high"],
      ["Unhandled promise rejection: No ad place", "medium"],
      ["console.error: Failed to load resource: ", "low"],
    ]);
    expect(r.findings[1]!.evidence.at(-1)).toMatch(/third-party script \(media\.ethicalads\.io\)/);
  });

  it("keys repeat downloads by URL without cache-busting parameters", () => {
    expect(assetIdentity("https://x.test/app.js?v=1727712000000")).toBe("https://x.test/app.js");
    expect(assetIdentity("https://x.test/app.js?_=abc&cb=1#h")).toBe("https://x.test/app.js");
    expect(assetIdentity("https://x.test/_next/image?url=%2Fa.png&w=64&q=75")).toBe("https://x.test/_next/image?url=%2Fa.png&w=64&q=75");
    // Twelve thumbnails of the same size from one image service are twelve files.
    const paths = Array.from({ length: 12 }, (_, i) => `/p${i}`);
    const pages = paths.map((p, i) =>
      fakePage(
        `${U}${p}`,
        span(`${p} :: load`, (s) => {
          s.network.requests = [{ url: `${U}/_next/image?url=%2Fimg${i}.png&w=64`, type: "Image", startOffsetMs: 0, durationMs: 5, kb: 1.4, thirdParty: false }];
        }),
      ),
    );
    expect(analyzeScan(fakeReport(pages, [])).findings).toEqual([]);
  });
});

describe("analyzeScan: false positives seen on a fourth round of sites", () => {
  it("ignores the vitals of a document on another origin", () => {
    const page = fakePage(`${U}/wiki/A`, undefined, {
      perfPage: perfPage({
        documents: [
          { url: `${U}/wiki/A`, timeOrigin: 0, vitals: { TTFB: vital(100) } },
          { url: "https://auth.example.org/CreateAccount", timeOrigin: 1, vitals: { TTFB: vital(2500), CLS: vital(0.4) } },
        ],
      }),
    });
    expect(analyzeScan(fakeReport([page, fakePage(`${U}/wiki/B`)], [])).findings).toEqual([]);
  });

  it("warns about a one-page crawl whose only links are to itself or other sites", () => {
    const start = fakePage(`${U}/`, undefined, {
      links: [`${U}/`, `${U}/#canvas`, "https://github.com/x/y"],
      perfPage: perfPage({ network: { totalRequests: 40, totalEncodedKB: 3000, fromCacheCount: 0 } }),
    });
    const w = analyzeScan(fakeReport([start], [])).coverageWarnings;
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/single-page app/);
  });
});

describe("analyzeScan: coverage warnings", () => {
  it("says so when the crawl barely reached the site, and not otherwise", () => {
    const tiny = fakePage(`${U}/`, undefined, {
      perfPage: perfPage({ network: { totalRequests: 3, totalEncodedKB: 15, fromCacheCount: 0 } }),
    });
    const w = analyzeScan(fakeReport([tiny], [])).coverageWarnings;
    expect(w).toHaveLength(2);
    expect(w[0]).toMatch(/only the start page/);
    expect(w[1]).toMatch(/nearly empty \(3 requests, 15 KB\)/);

    const normal = fakePage(`${U}/`, undefined, {
      links: [`${U}/a`],
      perfPage: perfPage({ network: { totalRequests: 40, totalEncodedKB: 900, fromCacheCount: 0 } }),
    });
    expect(analyzeScan(fakeReport([normal, fakePage(`${U}/a`)], [])).coverageWarnings).toEqual([]);
    expect(formatScanSummary(analyzeScan(fakeReport([tiny], [])))).toMatch(/⚠️ {2}The crawl reached only/);
  });

  it("says the site could not be reached, and no SPA / bot-check hint, when the start page's connection failed", () => {
    const message = `page.goto: net::ERR_CONNECTION_REFUSED at ${U}/`;
    const down = fakePage(`${U}/`, undefined, {
      status: "error",
      errors: [{ type: "navigation", message, url: `${U}/`, timestamp: 0 }],
      perfPage: perfPage({ network: { totalRequests: 1, totalEncodedKB: 0, fromCacheCount: 0 } }),
    });
    expect(analyzeScan(fakeReport([down], [])).coverageWarnings).toEqual([
      `Could not reach ${U}/: is the server running? (net::ERR_CONNECTION_REFUSED at ${U}/)`,
    ]);
    // A start page that failed to load for another reason: the page finding
    // says so, and the hints about what the site served do not apply.
    const slow = fakePage(`${U}/`, undefined, { status: "timeout" });
    expect(analyzeScan(fakeReport([slow], [])).coverageWarnings).toEqual([
      "The start page did not load (timeout), so the crawl had nothing to follow; see the page findings.",
    ]);
    // A crashed one did load: it is not called a page that did not load.
    const crashed = fakePage(`${U}/`, undefined, {
      status: "error",
      errors: [{ type: "crash", message: "renderer crashed", url: `${U}/`, timestamp: 0 }],
    });
    expect(analyzeScan(fakeReport([crashed], [])).coverageWarnings).toEqual([
      "The start page's renderer crashed; see the page-crash finding.",
    ]);
  });

  it("does not call a light start page a bot check when the crawl went on past it", () => {
    // A small static site: 3 requests and 2 KB on the start page, then nine
    // more pages. It was told it had maybe been served a bot check.
    const start = fakePage(`${U}/`, undefined, {
      links: [`${U}/a`],
      perfPage: perfPage({ network: { totalRequests: 3, totalEncodedKB: 2, fromCacheCount: 0 } }),
    });
    const rest = Array.from({ length: 9 }, (_, i) => fakePage(`${U}/p${i}`));
    expect(analyzeScan(fakeReport([start, ...rest], [])).coverageWarnings).toEqual([]);
  });
});

describe("RULE_PATTERNS", () => {
  it("names only patterns that exist in the catalog", () => {
    const dir = join(__dirname, "..", "..", "..", "..", "examples", "perf-patterns", "src", "patterns");
    const missing = Object.values(RULE_PATTERNS)
      .flat()
      .filter((name) => !existsSync(join(dir, `${name}.ts`)));
    expect(missing).toEqual([]);
  });
});

describe("withSidecarRequests", () => {
  const req = (url: string) => fakeRequest(url);

  it("puts each key's full list back in crawl order, keeping the report's list when it is longer", () => {
    const load = fakeSpan("/ :: load");
    load.network.requests = [req("a")];
    const c1 = fakeSpan("/ :: click #a");
    const c2 = fakeSpan("/ :: click #a");
    c2.network.requests = [req("x"), req("y")];
    const report = fakeReport([fakePage(`${U}/`, load)], [fakeAction(c1), fakeAction(c2)]);
    const out = withSidecarRequests(report, [
      { key: "/ :: load", requests: [req("a"), req("b")] },
      { key: "/ :: click #a", requests: [req("first")] },
      { key: "/ :: click #a", requests: [req("x")] },
    ]);
    expect(out.pages[0]!.perf!.network.requests.map((r) => r.url)).toEqual(["a", "b"]);
    expect(out.actions.map((a) => a.perf!.network.requests.map((r) => r.url))).toEqual([["first"], ["x", "y"]]);
    expect(report.pages[0]!.perf!.network.requests).toHaveLength(1);
  });
});

describe("deriveScanEndpoints", () => {
  const req = (url: string, type = "Fetch", thirdParty = false) => fakeRequest(url, { type, thirdParty });

  it("keeps same-site fetch / XHR, folds ids, and ranks by count", () => {
    const load = fakeSpan("/ :: load");
    load.network.requests = [
      req(`${U}/api/items?page=2`),
      req(`${U}/api/items/42`, "XHR"),
      req(`${U}/api/items/43`),
      req(`${U}/app.js`, "Script"),
      req("https://analytics.example/collect", "Fetch", true),
    ];
    load.network.requests.push(req(`${U}/api/items`));
    const eps = deriveScanEndpoints(fakeReport([fakePage(`${U}/`, load)], []));
    expect(eps.map((e) => [e.label, e.count])).toEqual([
      [`${U}/api/items`, 2],
      [`${U}/api/items/:id`, 2],
    ]);
    const re = new RegExp(endpointsPattern(eps)!);
    expect(re.test(`${U}/api/items?x=1`)).toBe(true);
    expect(re.test(`${U}/api/items/999`)).toBe(true);
    expect(re.test(`${U}/api/items/999/comments`)).toBe(false);
    expect(re.test(`${U}/api/itemsX`)).toBe(false);
    expect(re.test(`${U}/`)).toBe(false);
  });

  it("leaves out the site's own page URLs (data fetched from the route's URL)", () => {
    const load = fakeSpan("/ :: load");
    load.network.requests = [req(`${U}/blog?_rsc=abc`), req(`${U}/?_rsc=def`), req(`${U}/api/session`)];
    const report = fakeReport([fakePage(`${U}/`, load), fakePage(`${U}/blog`)], []);
    expect(deriveScanEndpoints(report).map((e) => e.label)).toEqual([`${U}/api/session`]);
  });

  it("leaves out the pages the crawled ones link to (a router prefetching them)", () => {
    const load = fakeSpan("/ :: load");
    load.network.requests = [req(`${U}/docs/z-index?_rsc=1`), req(`${U}/docs/clear?_rsc=2`), req(`${U}/api/session`)];
    const page = { ...fakePage(`${U}/`, load), links: [`${U}/docs/z-index`, `${U}/docs/clear`] };
    expect(deriveScanEndpoints(fakeReport([page], [])).map((e) => e.label)).toEqual([`${U}/api/session`]);
  });

  it("leaves out excluded URLs", () => {
    const load = fakeSpan("/ :: load");
    load.network.requests = [req(`${U}/plus/login?_rsc=1`), req(`${U}/api/session`)];
    const report = fakeReport([fakePage(`${U}/`, load)], []);
    expect(deriveScanEndpoints(report, { exclude: ["login"] }).map((e) => e.label)).toEqual([`${U}/api/session`]);
  });

  it("leaves out static files a page fetches (CSS chunks, WebAssembly, models)", () => {
    const load = fakeSpan("/ :: load");
    load.network.requests = [
      req(`${U}/_next/static/css/3a23b2.css`),
      req(`${U}/_nuxt/onig.wasm`),
      req(`${U}/models/car.glb`),
      req(`${U}/api/items.json`),
    ];
    expect(deriveScanEndpoints(fakeReport([fakePage(`${U}/`, load)], [])).map((e) => e.label)).toEqual([`${U}/api/items.json`]);
  });

  it("leaves out paths a CDN or host injects", () => {
    const load = fakeSpan("/ :: load");
    load.network.requests = [req(`${U}/cdn-cgi/rum?x=1`), req(`${U}/_vercel/insights/view`), req(`${U}/api/me`)];
    expect(deriveScanEndpoints(fakeReport([fakePage(`${U}/`, load)], [])).map((e) => e.label)).toEqual([`${U}/api/me`]);
  });

  it("returns no pattern when there is no endpoint", () => {
    expect(endpointsPattern(deriveScanEndpoints(fakeReport([], [])))).toBeNull();
  });
});

describe("format", () => {
  it("writes a table, a section per finding and catalog links", () => {
    const report = fakeReport([fakePage(`${U}/`, undefined, { links: [`${U}/a`] })], [], { errorClusters: [cluster("exception", "boom | pipe")] });
    const analysis = analyzeScan(report);
    const md = formatScanMarkdown(analysis, {
      url: U,
      startedAt: "2026-09-30T00:00:00.000Z",
      durationMs: 12_000,
      pagesVisited: 1,
      actions: 0,
      files: { baseline: "out/clean-report.json", chaos: {}, perfDir: "out/perf" },
    });
    expect(md).toContain("# chaosbringer scan: http://localhost:3000");
    expect(md).toContain("Chaos crawls: off");
    expect(md).toContain("| 🔴 | bug | [Uncaught exception: boom \\| pipe](#f1) |");
    expect(md).toContain('<a id="f1"></a>');
    expect(formatScanSummary(analysis)).toBe(
      `scan: 1 findings (1 high, 0 medium, 0 low)\n  🔴 [bug] Uncaught exception: boom | pipe — ${U}/`,
    );

    const perf = analyzeScan(fakeReport([fakePage(`${U}/`, span("/ :: load", (s) => (s.cpu.blockingMs = 300)))], []));
    const md2 = formatScanMarkdown(perf, {
      url: U,
      startedAt: "",
      durationMs: 0,
      pagesVisited: 1,
      actions: 0,
      chaos: { runs: [], endpoints: [] },
      files: { baseline: "a", chaos: {}, perfDir: "b" },
    });
    expect(md2).toContain("[long-task-click](https://github.com/mizchi/chaosbringer/blob/main/examples/perf-patterns/src/patterns/long-task-click.ts)");
    expect(md2).toContain("Chaos crawls: skipped");
  });

  it("counts the other places a finding was seen at in its where, not its other errors", () => {
    const files = { baseline: "a", chaos: {}, perfDir: "b" };
    const summary = { url: U, startedAt: "", durationMs: 0, pagesVisited: 1, actions: 0, files };
    // Four throws on one page read "/multi (+3)", as if four pages had thrown.
    const one = analyzeScan(fakeReport([fakePage(`${U}/multi`)], [], { errorClusters: [cluster("exception", "boom", [`${U}/multi`], 4)] }));
    expect(one.findings[0]).toMatchObject({ where: [`${U}/multi`], places: 1, occurrences: 4 });
    expect(formatScanSummary(one)).toMatch(new RegExp(`— ${U}/multi$`, "m"));
    expect(formatScanMarkdown(one, summary)).toContain(`| ${U}/multi | 4 |`);

    // Nine errors on seven pages: five listed, and the other six counted.
    const pages = [1, 2, 3, 4, 5, 6, 7].map((i) => `${U}/p${i}`);
    const seven = analyzeScan(fakeReport([fakePage(`${U}/`)], [], { errorClusters: [cluster("exception", "boom", pages, 9)] }));
    expect(seven.findings[0]).toMatchObject({ where: pages.slice(0, SCAN_WHERE_CAP), places: 7, occurrences: 9 });
    expect(formatScanSummary(seven)).toMatch(new RegExp(`— ${U}/p1 \\(\\+6\\)$`, "m"));

    // The same for an error only a fault produced: three on two pages.
    const clean = fakeReport([fakePage(`${U}/`), fakePage(`${U}/list`)], []);
    const chaos = fakeReport(clean.pages, [], { errorClusters: [cluster("unhandled-rejection", "boom", [`${U}/`, `${U}/list`], 3)] });
    const fragile = analyzeScan(clean, [{ fault: "status", report: chaos }]);
    expect(fragile.findings[0]).toMatchObject({ rule: "fault-new-error", places: 2, occurrences: 3 });
    expect(formatScanMarkdown(fragile, summary)).toContain(`| ${U}/ (+1) | 3 |`);
  });

  // `places` was required: a finding built by hand no longer typechecked, and
  // one read from a 0.13.0 scan-report.json, which has no `places`, lost its (+N).
  it("counts a finding without places by the places it lists", () => {
    const files = { baseline: "a", chaos: {}, perfDir: "b" };
    const summary = { url: U, startedAt: "", durationMs: 0, pagesVisited: 1, actions: 0, files };
    const finding: ScanFinding = {
      rule: "js-exception",
      severity: "high",
      category: "bug",
      title: "boom",
      where: [`${U}/a`, `${U}/b`, `${U}/c`],
      occurrences: 5,
      evidence: [],
      hint: "",
    };
    const analysis: ScanAnalysis = { findings: [finding], counts: { high: 1, medium: 0, low: 0 }, environment: [], coverageWarnings: [] };
    expect(formatScanSummary(analysis)).toMatch(new RegExp(`— ${U}/a \\(\\+2\\)$`, "m"));
    expect(formatScanMarkdown(analysis, summary)).toContain(`| ${U}/a (+2) | 5 |`);
  });

  it("gives each chaos crawl's report the command that reruns it", () => {
    const md = formatScanMarkdown(analyzeScan(fakeReport([fakePage(`${U}/`)], [])), {
      url: U,
      startedAt: "",
      durationMs: 0,
      pagesVisited: 1,
      actions: 0,
      chaos: {
        runs: [{ fault: "status", pagesVisited: 1, faultsInjected: 4, reproCommand: `chaosbringer scan --url ${U} --seed 7 --faults 500` }],
        endpoints: [],
      },
      files: { baseline: "out/clean-report.json", chaos: { status: "out/chaos-status-report.json" }, perfDir: "out/perf" },
    });
    expect(md).toContain(
      `- chaos crawl report (HTTP 500): \`out/chaos-status-report.json\`, rerun with \`chaosbringer scan --url ${U} --seed 7 --faults 500\``,
    );
    expect(md).toContain("To reproduce a resilience finding, rerun the `chaosbringer scan … --faults <fault>` command above");
  });

  it("says '… and N more' for the items the evidence leaves out, not for errors it sums up", () => {
    const md = (report: ReturnType<typeof fakeReport>) =>
      formatScanMarkdown(analyzeScan(report), {
        url: U,
        startedAt: "",
        durationMs: 0,
        pagesVisited: 1,
        actions: 0,
        files: { baseline: "a", chaos: {}, perfDir: "b" },
      });
    const more = (text: string) => text.match(/^- … and \d+ more$/gm) ?? [];

    // Seen 3×, summed up in one line: there is nothing more to list. It used
    // to print "… and 1 more" under a list of nothing.
    const errors = md(fakeReport([fakePage(`${U}/`)], [], { errorClusters: [cluster("exception", "boom", [`${U}/`, `${U}/a`], 3)] }));
    expect(errors).toContain("- 3× on 2 pages");
    expect(more(errors)).toEqual([]);

    // Seven files under a summary line: five listed, two left out (it said 1,
    // counting the summary line as a file).
    const lowUsage = [1, 2, 3, 4, 5, 6, 7].map((i) => ({ url: `/chunk-${i}.js`, totalBytes: 100 * 1024, usedBytes: 1024, usedPct: 1 }));
    const unused = md(
      fakeReport([fakePage(`${U}/`)], [], {
        perf: {
          vitals: {},
          slowestActions: [],
          hotInitiators: [],
          thirdParty: [],
          totals: { spans: 0, pages: 0 },
          coverage: {
            js: { totalBytes: 700 * 1024, usedBytes: 7 * 1024, usedPct: 1, lowUsage },
            css: { totalBytes: 0, usedBytes: 0, lowUsage: [] },
          },
        },
      }),
    );
    expect(unused).toContain("- /chunk-5.js: 1% used of 100 KB");
    expect(unused).not.toContain("/chunk-6.js");
    expect(more(unused)).toEqual(["- … and 2 more"]);
  });
});

describe("parseFaults", () => {
  it("maps 500 to the status crawl, dedupes, and refuses unknown or empty lists", () => {
    expect(parseFaults("500, hang,500")).toEqual(["status", "hang"]);
    expect(() => parseFaults("500,timeout")).toThrow(/unknown fault "timeout"/);
    expect(() => parseFaults(" , ")).toThrow(/at least one/);
  });
});
