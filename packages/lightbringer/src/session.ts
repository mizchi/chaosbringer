import type { CDPSession, Page } from "playwright";
import { webVitalsIife } from "./config";
import { DEFAULT_EVALUATE_TIMEOUT_MS, type CacheMode, type NetProfile } from "./defaults";
import { targetEmulation } from "./emulation";
import { cdpEndpoint } from "./targets";
import { BoundedEvaluator, raceTimeout } from "./evaluate";
import { awaitPendingPaint, PAINT_WAIT_MAX_MS, paintWaitRecord } from "./paint-wait";
import {
  browserCollector,
  type CollectorOptions,
  type DrainPayload,
  type PerfWindow,
} from "./browser";
import { PerfController } from "./controller";
import { PerfAccumulator } from "./accumulator";
import { readLayers, startAnimationTrace, startNetworkCapture, startTrace } from "./capture";
import { buildCompositing } from "./analyze/compositing";
import { buildReport, buildSpanReport, firstPartyDomainOf } from "./report";
import {
  buildCoverage,
  type Coverage,
  type CoverageArtifact,
  type JSCoverageEntry,
  type CSSCoverageEntry,
} from "./analyze/coverage";
import type { NetReq } from "./analyze/network";
import { summarizeHeapProfile, type HeapProfileReport, type SamplingHeapProfileNode } from "./analyze/heap-profile";

/** V8's default: one sample per 32 KiB allocated on average. */
const HEAP_SAMPLING_INTERVAL = 32768;
import type {
  CssProfile,
  MediaReport,
  PerfReport,
  RenderBlocking,
  Settle,
  SpanReport,
} from "./report-types";

// ---------------------------------------------------------------------------
// Reusable measurement session. Works with any Playwright Page + CDPSession, so
// the collection logic isn't tied to @playwright/test — the fixture (src/fixture.ts)
// and the CLI driver (src/cli.ts) both build on it.
// ---------------------------------------------------------------------------

export interface SessionOptions {
  /** CPU throttling multiplier (1 = off) */
  cpuRate?: number;
  /** network emulation profile (bytes/s, ms), or null for none */
  netProfile?: NetProfile | null;
  /** the HTTP cache for the run (see CacheMode); unset leaves it as the context has it */
  cache?: CacheMode | null;
  /** add per-selector SelectorStats to the trace (requires trace) */
  cssStats?: boolean;
  /** capture a Chrome trace, streamed to tracePath */
  trace?: boolean;
  /** where to stream the trace (required when trace is true) */
  tracePath?: string;
  /** record JS/CSS coverage across the scenario */
  coverage?: boolean;
  /** force a GC at span boundaries (retained-only memory deltas) */
  memGc?: boolean;
  /**
   * run V8's sampling heap profiler from start to finish and report, as
   * `heapProfile`, which functions allocated what was still live at the end
   * (after a forced GC). The page's target only: out-of-process iframes are not
   * sampled. Sessions overlapping on one page share V8's one sampler, so a
   * later one's profile also holds what was sampled since the earliest started.
   */
  heapProfile?: boolean;
  /**
   * report `softNavigations`, each soft navigation's vitals (default false).
   * It registers web-vitals' callbacks a second time in the page, which adds
   * event listeners: `jsEventListeners` reads higher with it on. The page's
   * collector is installed by its first session, with that session's choice.
   */
  softNavigations?: boolean;
  /**
   * report `compositing`: animations that could not run on the compositor
   * (from blink.animations trace events: added to the trace when one runs,
   * traced alone otherwise) and, at finish(), the current document's layer
   * count with its compositing reasons (LayerTree domain)
   */
  compositing?: boolean;
  /** max time to wait for settle before marking a span capped (ms, default 5000) */
  settleTimeoutMs?: number;
  /** default settle for measure()/end() (default: two animation frames) */
  settle?: Settle;
  /**
   * max time one in-page read (page.evaluate) at a span boundary or in finish()
   * may take before its fallback is used (ms, default 5000). A page whose
   * document request never answers otherwise holds every read for minutes.
   */
  evaluateTimeoutMs?: number;
  /**
   * Install the in-page collector with page.addInitScript (default true). Pass
   * false when the caller already installed collectorInitScript() at CONTEXT
   * level — before its own init scripts, so the collector captures the unpatched
   * clock (e.g. ahead of a clock-skew runtime fault). The page's sessions
   * share one such script, and the last of them to finish removes it: a
   * document loaded after that has no collector unless a session starts first.
   */
  installCollector?: boolean;
  /**
   * Count out-of-process iframes' network traffic (default true). Under site
   * isolation (headed Chromium, a real Chrome over CDP, `--site-per-process`)
   * a cross-site iframe runs on its own CDP target, and the page's session
   * sees only its document request. On, the session auto-attaches to those
   * targets (nested ones too), holding each new one until its Network domain
   * is on, so its requests join the page's under the same span ownership
   * rule; the CPU / network throttling the session applies is applied to them
   * too. Their long tasks, render metrics and web-vitals are not collected.
   */
  oopif?: boolean;
  /**
   * Read each small JSON answer to a Fetch / XHR (64 KB or less on the wire)
   * and keep the hashes of its string and number values, never the values,
   * so the waterfall graph can tell a request chain that needs each answer
   * from one that does not (`network.waterfall` advice). Default true; false
   * reads no response body.
   */
  responseValues?: boolean;
  /**
   * Before its final drain, finish() waits — bounded: 5 frames at normal
   * cadence, 8 in all, 1 s — for a contentful paint or a larger image the
   * browser has drawn but not yet presented, so `report.vitals` carry it
   * (Chromium reports FCP and an image's LCP only once the frame is
   * presented). All spans are closed by then, so no span's window or duration
   * moves. Skipped when the last span's settle capped or a read timed out.
   * Default true; false skips it (a driver that waits itself, as chaosbringer
   * does).
   */
  awaitPaint?: boolean;
  /**
   * Leave out the document that is loaded when the session starts: its
   * records and vitals never reach this session's report. For a session
   * opened right before the navigation it measures (a crawler's load span),
   * on a page an earlier session already measured: that page's document is
   * still loaded, and would otherwise be counted again. Default false: the
   * session adopts the current document, including whatever it recorded
   * since an earlier session's finish().
   */
  excludeCurrentDocument?: boolean;
}

/** Name of the CDP binding the collector pushes an unloading document's data through. */
export const EMIT_BINDING = "__lbEmit";

/**
 * Open sessions per CDP session. The binding is one per client in Chromium
 * (no reference count of its own: one Runtime.removeBinding silences it for
 * every listener), so only the last session to finish removes it.
 */
const bindingUsers = new WeakMap<CDPSession, number>();

/**
 * Open sessions per page, and the page-level collector init script the first
 * of them that installs one added (`installCollector`). The script is shared:
 * a session starting while one is open does not inject the collector a second
 * time, and only the page's last session to finish removes it, so a session
 * finishing earlier does not leave a concurrent one (whichever installed the
 * script) without a collector on the next document. `heapUsers` counts the
 * open sessions sampling the heap: V8 keeps one sampler per isolate, so every
 * CDP session on the page shares it, and only the last of them stops it.
 */
const pageSessions = new WeakMap<Page, { users: number; heapUsers: number; script?: Promise<unknown> }>();

const collectorScriptCache = new Map<string, string>();

/**
 * The complete in-page collector (web-vitals IIFE + collector invocation) as an
 * init-script string, for callers that install it themselves — typically with
 * `context.addInitScript({ content: collectorInitScript() })` ahead of other init
 * scripts, combined with `startSession(..., { installCollector: false })`.
 * Idempotent per document: injecting it twice registers the observers once.
 *
 * `frames: false` leaves the rAF frame probe off until a span begins (see
 * PerfStore.startFrames), for a collector that is installed on every page but
 * only occasionally measured. Default true. `softNavigations: true` also
 * measures each soft navigation's vitals (see SessionOptions.softNavigations).
 */
export function collectorInitScript(opts: CollectorOptions = {}): string {
  const frames = opts.frames !== false;
  const softNavigations = opts.softNavigations === true;
  const key = `${frames} ${softNavigations}`;
  let script = collectorScriptCache.get(key);
  if (script === undefined) {
    // The options object is inlined as a literal: the collector runs inside the
    // page, so it cannot close over anything on the node side.
    const literal = { ...(frames ? {} : { frames: false }), ...(softNavigations ? { softNavigations: true } : {}) };
    const arg = Object.keys(literal).length > 0 ? JSON.stringify(literal) : "";
    script = `${webVitalsIife()}\n;(${browserCollector.toString()})(${arg});\n`;
    collectorScriptCache.set(key, script);
  }
  return script;
}

export interface PerfSession {
  controller: PerfController;
  /** uncaught page errors observed during the run */
  pageErrors: string[];
  /**
   * The report of `controller.spans[index]` from what the session has gathered
   * so far, without finishing it — for a driver that decides its next step by
   * what the last one cost. `end()` drained the page before recording the
   * span, so its long tasks and interactions are in; a request still in
   * flight counts without its bytes, and trace-level paint / GPU numbers are
   * left out (the trace is only read at `finish`). Pure node-side filtering:
   * no page or CDP call. Undefined for an index with no recorded span.
   */
  peekSpan: (index: number) => SpanReport | undefined;
  /**
   * Every request the capture has seen so far, in the order they started,
   * with their wall-clock start (`startEpochMs`, the clock the span windows in
   * `controller.spans` use). A caller that learns about a request some other
   * way (a route handler) can find which span it started in. A snapshot: no
   * page or CDP call.
   */
  requests: () => NetReq[];
  /** finalize: gather everything and build the report (`title` labels it) */
  finish: (title: string) => Promise<{
    report: PerfReport;
    covArtifact?: CoverageArtifact;
  }>;
}

/** The browser-side eval bodies, shared verbatim by finish(). */
function readGlRenderer(): string | null {
  try {
    const gl = document.createElement("canvas").getContext("webgl");
    if (!gl) return null;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    return ext
      ? (gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) as string)
      : (gl.getParameter(gl.RENDERER) as string);
  } catch {
    return null;
  }
}
function readCssProfile(): CssProfile {
  let cssRules = 0;
  let selectors = 0;
  let styleSheets = 0;
  const walk = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      const sel = (rule as CSSStyleRule).selectorText;
      if (sel) {
        cssRules += 1;
        selectors += sel.split(",").length;
      }
      const nested = (rule as CSSGroupingRule).cssRules;
      if (nested) walk(nested);
    }
  };
  for (const sheet of Array.from(document.styleSheets)) {
    styleSheets += 1;
    try {
      walk(sheet.cssRules);
    } catch {
      /* cross-origin stylesheet — rules not readable */
    }
  }
  return {
    styleSheets,
    cssRules,
    selectors,
    domNodes: document.getElementsByTagName("*").length,
  };
}
const TEXTUAL_MIME =
  /^(?:text\/|image\/(?:svg|x-icon|vnd\.microsoft\.icon)|font\/(?:ttf|otf|sfnt)|application\/(?:javascript|x-javascript|ecmascript|json|[\w.+-]*\+json|xml|[\w.+-]*\+xml|wasm|graphql|x-font-ttf|font-sfnt|vnd\.ms-fontobject))/i;
const TEXTUAL_NAME = /\.(?:m?js|cjs|css|json|map|html?|xml|svg|txt|md|csv|wasm|graphql|ttf|otf|eot|ico)(?:[?#]|%3F|$)/i;

/**
 * Keep only compressible responses among the page's "uncompressed" ones, by
 * the MIME type CDP recorded (the page's resource timing has no reliable
 * type: Chromium leaves `contentType` undefined). A declared non-text type
 * is binary data (a 3D model, an archive); a response with no type counts
 * only when its name says text — remix.run's untyped binary .pts point
 * clouds read as uncompressed text. A response the capture did not see keeps
 * its entry, as before. Exported for tests.
 */
export function keepTextualUncompressed(media: MediaReport, reqs: ReadonlyArray<{ url: string; mimeType?: string }>): void {
  const mime = new Map<string, string>();
  for (const r of reqs) if (r.mimeType !== undefined) mime.set(r.url, r.mimeType);
  const textual = (url: string) => {
    const m = mime.get(url);
    if (m === undefined) return true;
    return m ? TEXTUAL_MIME.test(m) : TEXTUAL_NAME.test(url);
  };
  const before = media.uncompressed.length;
  media.uncompressed = media.uncompressed.filter((u) => textual(u.url));
  const dropped = before - media.uncompressed.length;
  if (dropped > 0 && media.uncompressedCount !== undefined) media.uncompressedCount -= dropped;
}

function readMedia(): MediaReport {
  const res = performance.getEntriesByType(
    "resource",
  ) as PerformanceResourceTiming[];
  const byUrl = new Map(res.map((r) => [r.name, r]));
  const dpr = window.devicePixelRatio || 1;
  let imageCount = 0;
  let imageBytes = 0;
  const oversized: MediaReport["oversized"] = [];
  for (const img of Array.from(document.images)) {
    const url = img.currentSrc || img.src;
    const nW = img.naturalWidth;
    const nH = img.naturalHeight;
    if (!url || !nW || !nH) continue;
    imageCount += 1;
    const r = byUrl.get(url);
    const bytes = r ? r.encodedBodySize || r.transferSize || 0 : 0;
    imageBytes += bytes;
    const rect = img.getBoundingClientRect();
    const rW = Math.round(rect.width);
    const rH = Math.round(rect.height);
    if (rW > 0 && rH > 0) {
      const overFetch = (nW * nH) / (rW * rH * dpr * dpr);
      if (overFetch >= 4) {
        oversized.push({
          url,
          naturalPx: `${nW}x${nH}`,
          renderedPx: `${rW}x${rH}`,
          overFetch: Math.round(overFetch * 10) / 10,
          kb: Math.round(bytes / 102.4) / 10,
        });
      }
    }
  }
  oversized.sort((a, b) => b.kb - a.kb);
  const textType = new Set([
    "script",
    "link",
    "css",
    "fetch",
    "xmlhttprequest",
    "other",
  ]);
  const uncompressed: MediaReport["uncompressed"] = [];
  // initiatorType says who asked, not what came back: a font or an image
  // fetched from CSS (`css`) or a preload (`link`) is already compressed, and
  // decoded ≈ encoded is expected for it. Skip those by content type (Chrome
  // reports it on the entry) or, failing that, by extension. SVG, TTF / OTF
  // and ICO are left in: they compress well.
  const alreadyCompressedType = /^(image\/(?!svg)|font\/woff|video\/|audio\/|application\/(zip|gzip|x-brotli))/i;
  // `%3F`: a query written into the path escaped (fontawesome-webfont.woff%3Fv=3.2.1).
  const alreadyCompressedExt = /\.(woff2?|png|jpe?g|gif|webp|avif|mp4|webm|mp3|ogg|zip|gz|br)(?:[?#]|%3F|$)/i;
  for (const r of res) {
    if (!textType.has(r.initiatorType)) continue;
    const contentType = (r as PerformanceResourceTiming & { contentType?: string }).contentType ?? "";
    if (alreadyCompressedType.test(contentType) || alreadyCompressedExt.test(r.name)) continue;
    const enc = r.encodedBodySize;
    const dec = r.decodedBodySize;
    if (!enc || !dec || enc < 20_000) continue; // skip tiny / cross-origin (no TAO)
    const ratio = dec / enc;
    if (ratio < 1.1) {
      uncompressed.push({
        url: r.name,
        kb: Math.round(enc / 102.4) / 10,
        ratio: Math.round(ratio * 100) / 100,
        type: r.initiatorType,
      });
    }
  }
  uncompressed.sort((a, b) => b.kb - a.kb);
  return {
    imageCount,
    imageKB: Math.round(imageBytes / 102.4) / 10,
    oversized: oversized.slice(0, 10),
    uncompressed: uncompressed.slice(0, 10),
    oversizedCount: oversized.length,
    uncompressedCount: uncompressed.length,
  };
}
function readRenderBlocking(): RenderBlocking {
  const stylesheets: string[] = [];
  const scripts: string[] = [];
  const head = document.head;
  if (head) {
    for (const link of Array.from(
      head.querySelectorAll<HTMLLinkElement>("link[rel~=stylesheet]"),
    )) {
      if (link.hasAttribute("disabled")) continue;
      const m = (link.getAttribute("media") || "all").toLowerCase();
      if (m === "all" || m === "screen" || m === "")
        stylesheets.push(link.getAttribute("href") || "");
    }
    for (const s of Array.from(
      head.querySelectorAll<HTMLScriptElement>("script[src]"),
    )) {
      if (
        !s.hasAttribute("async") &&
        !s.hasAttribute("defer") &&
        (s.getAttribute("type") || "") !== "module"
      )
        scripts.push(s.getAttribute("src") || "");
    }
  }
  return { stylesheets, scripts };
}

export async function startSession(
  page: Page,
  client: CDPSession,
  opts: SessionOptions = {},
): Promise<PerfSession> {
  const cpuRate = opts.cpuRate ?? 1;
  const memGc = opts.memGc ?? false;

  const accumulator = new PerfAccumulator();
  // With excludeCurrentDocument, payloads are held until the startup
  // document's timeOrigin is known: one that arrived before ignoreDocument()
  // would otherwise be merged for good.
  let held: DrainPayload[] | undefined =
    opts.excludeCurrentDocument === true ? [] : undefined;
  // An unloading document pushes its undrained remainder through this binding
  // (pagehide / visibilitychange→hidden), so navigating mid-span loses nothing.
  const onBinding = (e: unknown) => {
    const ev = e as { name?: string; payload?: string };
    if (ev.name !== EMIT_BINDING || typeof ev.payload !== "string") return;
    try {
      const p = JSON.parse(ev.payload) as DrainPayload;
      if (held) held.push(p);
      else accumulator.add(p);
    } catch {
      /* malformed payload: ignore */
    }
  };
  // One evaluator for the controller and finish(): a read that timed out in
  // end() makes finish()'s reads return at once while the page is still hung.
  const evaluator = new BoundedEvaluator(
    page,
    opts.evaluateTimeoutMs ?? DEFAULT_EVALUATE_TIMEOUT_MS,
  );

  // Counted before anything below can throw, and uncounted by release() if it
  // does: a count left behind would keep this client's binding (or this
  // page's init script) installed for good.
  const shared = pageSessions.get(page) ?? { users: 0, heapUsers: 0 };
  shared.users++;
  pageSessions.set(page, shared);
  if (opts.installCollector !== false && !shared.script)
    shared.script = page.addInitScript({ content: collectorInitScript({ softNavigations: opts.softNavigations === true }) });
  bindingUsers.set(client, (bindingUsers.get(client) ?? 0) + 1);
  client.on("Runtime.bindingCalled", onBinding);

  // Teardown of what this session installed, at finish() or when startSession
  // throws. The binding goes with the client's last session (a concurrent one
  // still reads it); the current document's collector is detached, and the
  // init script removed, with the page's last. Detach first, so no emit races
  // the final drain: an emit sent before the detach arrives ahead of its
  // reply, while still listened to. CDP's Runtime.removeBinding keeps future
  // documents from getting the binding but leaves the function in existing
  // ones (calling it just stops reaching node), hence detach(). Runtime stays
  // enabled: the client may be the caller's, using it too. Both teardown
  // commands are answered on the renderer's main thread, so on a page whose
  // reads time out they wait as long as the page hangs: they are sent there
  // without waiting, and elsewhere waited for one bounded read at most. The
  // detach is queued on such a page too (evaluates on a page run in order, so
  // it lands before a later session's attach()), or its collector would keep
  // draining records into the removed binding once the page recovers. The
  // client's ownership is checked again after the detach's await: a session
  // started meanwhile counted itself before sending its addBinding, so it
  // either keeps the binding or sends addBinding after the removal.
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    const teardown: Promise<unknown>[] = [];
    const clientUsers = (bindingUsers.get(client) ?? 1) - 1;
    if (clientUsers > 0) bindingUsers.set(client, clientUsers);
    else bindingUsers.delete(client);
    const lastOnPage = --shared.users === 0;
    if (lastOnPage) {
      if (pageSessions.get(page) === shared) pageSessions.delete(page);
      // The document's collector is the page's, whichever client reads it.
      const detach = () => {
        (window as unknown as PerfWindow).__perf?.detach?.();
        return null;
      };
      if (evaluator.stalled) void page.evaluate(detach).catch(() => {});
      else await evaluator.evaluate<null>(detach, () => null);
    }
    if (clientUsers <= 0 && !bindingUsers.has(client))
      teardown.push(
        client.send("Runtime.removeBinding", { name: EMIT_BINDING }).catch(() => {}),
      );
    // Playwright 1.63+ returns a Disposable; older versions return nothing,
    // and their script stays.
    if (lastOnPage && shared.script)
      teardown.push(
        shared.script
          .then((s) => {
            const d = s as { dispose?: () => Promise<void> } | undefined;
            return typeof d?.dispose === "function" ? d.dispose() : undefined;
          })
          .catch(() => {}),
      );
    if (!evaluator.stalled)
      await raceTimeout(Promise.all(teardown), evaluator.timeoutMs, () => undefined);
  };

  // Leaves the page's shared heap sampler, reading it first when asked. An
  // earlier finisher reads with getSamplingProfile, which leaves the sampler
  // running for the others: its stopSampling would make theirs fail. Bounded
  // like the evaluator's reads: HeapProfiler commands are answered on the
  // renderer's main thread, so a hung page never answers them. On a page whose
  // reads already timed out, the last session's stop is sent without waiting,
  // so the sampler still stops once the page recovers.
  let sampling = false;
  const leaveSampler = async (read: boolean): Promise<HeapProfileReport | undefined> => {
    if (!sampling) return undefined;
    sampling = false;
    const last = --shared.heapUsers === 0;
    if (!read && !last) return undefined;
    const method = last ? "HeapProfiler.stopSampling" : "HeapProfiler.getSamplingProfile";
    if (evaluator.stalled) {
      void client.send(method).catch(() => {});
      return undefined;
    }
    const take = async () => {
      // Twice, as the span-boundary GC does: one leaves recently promoted
      // objects. Only what survives is in the profile (the sampler drops
      // collected objects).
      if (read) {
        await client.send("HeapProfiler.collectGarbage").catch(() => {});
        await client.send("HeapProfiler.collectGarbage").catch(() => {});
      }
      return (await client.send(method).catch(() => undefined)) as
        | { profile?: { head: SamplingHeapProfileNode } }
        | undefined;
    };
    const sampled = await raceTimeout(take(), evaluator.timeoutMs, () => undefined);
    return read && sampled?.profile ? summarizeHeapProfile(sampled.profile, HEAP_SAMPLING_INTERVAL) : undefined;
  };

  // A broken / stale build typically throws; capture it so the report can warn.
  const pageErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));

  const setUp = async () => {
    if (opts.installCollector !== false) await shared.script;
    // The binding is only exposed to (and reported from) pages while this
    // session's Runtime domain is enabled.
    await client.send("Runtime.enable").catch(() => {});
    await client.send("Runtime.addBinding", { name: EMIT_BINDING }).catch(() => {});

    // An earlier session's finish() detached the current document's collector:
    // re-attach it, so what it recorded since then (and records from now on)
    // reach this session. Or, with excludeCurrentDocument, leave it detached
    // and drop whatever of it reaches the accumulator (begin()'s drain, an
    // emit of a collector no session detached).
    const exclude = opts.excludeCurrentDocument === true;
    const currentOrigin = await evaluator.evaluate<number | null>(
      exclude
        ? () => performance.timeOrigin
        : () => {
            (window as unknown as PerfWindow).__perf?.attach?.();
            return performance.timeOrigin;
          },
      () => null,
    );
    if (exclude && currentOrigin !== null) accumulator.ignoreDocument(currentOrigin);
    // add() now drops the startup document's held payloads; a read that timed
    // out merges them all, as before.
    const early = held ?? [];
    held = undefined;
    for (const p of early) accumulator.add(p);

    await client.send("Performance.enable");
    if (opts.heapProfile) {
      await client.send("HeapProfiler.enable");
      await client.send("HeapProfiler.startSampling", { samplingInterval: HEAP_SAMPLING_INTERVAL });
      sampling = true;
      shared.heapUsers++;
    }
    const emulation = targetEmulation({ cpuRate, netProfile: opts.netProfile ?? null, cache: opts.cache ?? null });
    const network = await startNetworkCapture(client, {
      childTargets: opts.oopif !== false,
      responseValues: opts.responseValues !== false,
      // An OOPIF runs in its own renderer and its requests on its own target:
      // throttling set on the page's session does not reach it.
      onChild: async (child) => {
        for (const c of emulation) await child.send(c.method, c.params).catch(() => {});
      },
    });
    const pageTarget = cdpEndpoint(client);
    for (const c of emulation) await pageTarget.send(c.method, c.params);
    if (opts.cache === "cold") await client.send("Network.clearBrowserCache");
    const finishTrace =
      opts.trace && opts.tracePath
        ? await startTrace(client, opts.tracePath, opts.cssStats ?? false, opts.compositing === true)
        : undefined;
    const finishAnimationTrace = opts.compositing && !finishTrace ? await startAnimationTrace(client) : undefined;
    // Coverage spans the whole scenario (resetOnNavigation:false). Chromium-only.
    if (opts.coverage && page.coverage) {
      await page.coverage.startJSCoverage({
        resetOnNavigation: false,
        reportAnonymousScripts: false,
      });
      await page.coverage.startCSSCoverage({ resetOnNavigation: false });
    }

    const controller = new PerfController(page, client, {
      settle: opts.settle,
      memGc,
      settleTimeoutMs: opts.settleTimeoutMs,
      accumulator,
      evaluator,
    });
    return { network, finishTrace, finishAnimationTrace, controller };
  };
  const { network, finishTrace, finishAnimationTrace, controller } = await setUp().catch(async (e: unknown) => {
    client.off("Runtime.bindingCalled", onBinding);
    await leaveSampler(false);
    await release();
    throw e;
  });
  const finishNetwork = network.requests;

  const finish = async (title: string) => {
    // A paint drawn but not yet presented is reported a few frames late; wait
    // for it here, after every span closed and before the drain that copies
    // the vitals. Not on a page whose reads time out (it cannot answer), nor
    // after a capped settle (the paint then waits on the network). A page
    // that started hanging after the last span leaves the check unanswered:
    // the evaluator takes it over, so the reads below wait out the rest of one
    // bounded wait in all instead of one more each.
    let unanswered: Promise<unknown> | undefined;
    const paint =
      opts.awaitPaint !== false && !evaluator.stalled && !controller.spans.at(-1)?.capped
        ? await awaitPendingPaint(page, {
            maxMs: Math.min(PAINT_WAIT_MAX_MS, evaluator.timeoutMs),
            onUnanswered: (p) => {
              unanswered = p;
            },
          })
        : undefined;
    if (unanswered && paint) await evaluator.adopt(unanswered, paint.waitedMs);
    await release();
    // Final drain of the current document (flushes pending observer records).
    await controller.drain();
    client.off("Runtime.bindingCalled", onBinding);
    // Each read falls back (as a failed evaluate always did) on timeout too.
    const glRenderer = await evaluator.evaluate<string | null>(readGlRenderer, () => null);
    const css = await evaluator.evaluate<CssProfile | undefined>(
      readCssProfile,
      () => undefined,
    );

    let coverage: Coverage | undefined;
    let covArtifact: CoverageArtifact | undefined;
    if (opts.coverage && page.coverage) {
      const jsCov = await page.coverage.stopJSCoverage().catch(() => []);
      const cssCov = await page.coverage.stopCSSCoverage().catch(() => []);
      const built = buildCoverage(
        jsCov as unknown as JSCoverageEntry[],
        cssCov as unknown as CSSCoverageEntry[],
      );
      coverage = built.coverage;
      covArtifact = built.artifact;
    }

    const media = await evaluator.evaluate<MediaReport | undefined>(
      readMedia,
      () => undefined,
    );
    const renderBlocking = await evaluator.evaluate<RenderBlocking | undefined>(
      readRenderBlocking,
      () => undefined,
    );

    const heapProfile = await leaveSampler(true);

    const url = page.url();
    // The answers read for the waterfall's data-flow check land on their
    // requests a CDP round trip after loadingFinished.
    await network.settled();
    const reqs = finishNetwork();
    // Leave the OOPIF targets: a page that outlives the session (CDP attach)
    // must not keep its new iframes waiting on a client that stopped reading.
    await network.stop();
    const traced = finishTrace ? await finishTrace() : undefined;
    const renderEvents = traced?.renderEvents;
    const animationEvents = traced?.animationEvents ?? (finishAnimationTrace ? await finishAnimationTrace() : []);
    const layerStats = opts.compositing ? await readLayers(client) : undefined;

    const report = buildReport(
      title,
      url,
      accumulator,
      controller.spans,
      reqs,
      renderEvents,
    );

    if (css) report.css = css;
    if (
      renderBlocking &&
      (renderBlocking.stylesheets.length || renderBlocking.scripts.length)
    )
      report.renderBlocking = renderBlocking;
    if (media) keepTextualUncompressed(media, reqs);
    if (
      media &&
      (media.oversized.length || media.uncompressed.length || media.imageCount)
    )
      report.media = media;
    if (coverage) report.coverage = coverage;
    if (heapProfile) report.heapProfile = heapProfile;
    if (opts.compositing) {
      const compositing = buildCompositing(animationEvents, layerStats);
      if (compositing) report.compositing = compositing;
    }
    if (glRenderer) report.glRenderer = glRenderer;
    if (pageErrors.length) report.pageErrors = pageErrors;
    if (Object.keys(controller.vitalsBudget).length > 0)
      report.vitalsBudget = controller.vitalsBudget;
    if (!accumulator.sawDocument) report.collectorMissing = true;
    if (accumulator.clockPatched) report.clockPatched = true;
    if (opts.trace && opts.tracePath) report.tracePath = opts.tracePath;
    if (paint && paint.initial.length > 0) report.paintWait = paintWaitRecord(paint);

    return { report, covArtifact };
  };

  const peekSpan = (index: number): SpanReport | undefined => {
    const raw = controller.spans[index];
    if (!raw) return undefined;
    let url = "";
    try {
      url = page.url();
    } catch {
      // A closed page: every request counts as first-party, as with no host.
    }
    // `finishNetwork` only snapshots the capture; it stops nothing.
    return buildSpanReport(
      raw,
      accumulator,
      finishNetwork(),
      firstPartyDomainOf(url),
      undefined,
      controller.spans.map((s) => s.startEpochMs),
    );
  };

  return { controller, pageErrors, peekSpan, requests: () => finishNetwork(), finish };
}
