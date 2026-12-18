import fs from "node:fs";
import type { CDPSession } from "playwright";
import {
  summarizeInitiator,
  type BfcacheReason,
  type NetReq,
  type CdpInitiator,
} from "./analyze/network";
import { parseServerTiming, type CdpResourceTiming } from "./analyze/request-detail";
import { jsonValueHashes } from "./analyze/waterfall";
import type { TraceEvent } from "./analyze/render";
import {
  cdpEndpoint,
  childTargets,
  type CdpEndpoint,
  type ChildTarget,
} from "./targets";

// ---------------------------------------------------------------------------
// CDP network capture (epoch ms).
// requestWillBeSent carries both timestamp (monotonic s) and wallTime (epoch s).
// loadingFinished carries timestamp (monotonic s) only, hence:
//   startEpochMs = wallTime * 1000
//   endEpochMs   = startEpochMs + (endMono - startMono) * 1000
// The NetReq record shape and its summarizer live in ./analyze/network.
//
// Events come from the page's session and from each out-of-process iframe's
// target (./targets). The monotonic clock is the browser's, shared by every
// target, so the arithmetic above holds across them.
// ---------------------------------------------------------------------------

/** The scope of the page's own session in a {@link NetworkRecorder}. */
export const PAGE_SCOPE = "";

/**
 * Pure store of CDP Network events from one or more targets. `scope` names
 * the target an event came from ({@link PAGE_SCOPE} for the page's session, a
 * child's sessionId otherwise): requestIds are only unique per target — a
 * renderer numbers its own requests — so records are keyed by scope and
 * requestId.
 *
 * The one id shared across targets is a navigation's: an OOPIF's document
 * request is sent from the parent's target (its `requestWillBeSent` is on the
 * parent's session) but its body is streamed into the iframe's own process, so
 * `loadingFinished` for the same requestId arrives on the child's target. An
 * event whose requestId is unknown in its own scope therefore completes the
 * latest Document request with that id from any scope.
 */
export class NetworkRecorder {
  private readonly reqs = new Map<string, NetReq>();
  /** latest Document request by bare requestId (navigation ids are browser-wide) */
  private readonly documents = new Map<string, NetReq>();
  /** requests answered by `requestServedFromCache` (memory cache); not reported, `fromCache` keeps its meaning */
  private readonly servedFromMemory = new WeakSet<NetReq>();
  /** the page's main frame (Page.getFrameTree at capture start); unknown, no request is a main-frame navigation */
  private mainFrameId: string | undefined;
  /** Page.backForwardCacheNotUsed explanations by loaderId, joined to their navigation in requests() */
  private readonly bfcacheMisses = new Map<string, BfcacheReason[]>();

  /** page-target Document requests sent before the main frame was known, with their frame and loader */
  private unclassified: Array<{ r: NetReq; frameId?: string; loaderId?: string }> | undefined = [];

  /**
   * Name the page's main frame: its Document requests on the page's own target
   * become navigations, those already sent included (the page can navigate
   * between Network.enable and the Page.getFrameTree answer).
   */
  setMainFrame(frameId: string): void {
    this.mainFrameId = frameId;
    for (const u of this.unclassified ?? []) this.markNavigation(u.r, u.frameId, u.loaderId);
    this.unclassified = undefined;
  }

  private markNavigation(r: NetReq, frameId: string | undefined, loaderId: string | undefined): void {
    if (frameId !== this.mainFrameId) return;
    r.mainFrame = true;
    if (loaderId) r.loaderId = loaderId;
  }

  /** Feed one CDP event (`Network.*`); others are ignored. */
  handle(scope: string, method: string, params: unknown): void {
    switch (method) {
      case "Network.requestWillBeSent": {
        const p = params as {
          requestId: string;
          request: { url: string; initialPriority?: string };
          type?: string;
          timestamp: number;
          wallTime: number;
          initiator?: CdpInitiator;
          redirectResponse?: CdpRedirectResponse;
          frameId?: string;
          loaderId?: string;
        };
        // A redirect re-sends the same requestId: the chain is one request
        // (its last hop), as it always was. Only its first hop's URL and
        // initial priority are carried over.
        const prev = p.redirectResponse ? this.reqs.get(key(scope, p.requestId)) : undefined;
        const r: NetReq = {
          url: p.request.url,
          type: p.type ?? "Other",
          startMono: p.timestamp,
          startEpochMs: p.wallTime * 1000,
          initiator: summarizeInitiator(p.initiator),
        };
        const initialPriority = prev ? prev.initialPriority : p.request.initialPriority;
        if (initialPriority) r.initialPriority = initialPriority;
        if (p.request.initialPriority) r.priority = p.request.initialPriority;
        if (prev) r.firstUrl = prev.firstUrl ?? prev.url;
        // A hop the browser made up without asking the server (an HSTS
        // upgrade to https) made no round trip: it is not counted.
        if (prev) {
          const count = (prev.redirectCount ?? 0) + (isInternalRedirect(p.redirectResponse!) ? 0 : 1);
          if (count > 0) {
            r.redirectCount = count;
            r.redirectMs = (prev.redirectMs ?? 0) + (p.timestamp - prev.startMono) * 1000;
          }
        }
        // An OOPIF's own target never sends the main frame's navigation.
        if (r.type === "Document" && scope === PAGE_SCOPE) {
          if (this.mainFrameId !== undefined) this.markNavigation(r, p.frameId, p.loaderId);
          else this.unclassified?.push({ r, frameId: p.frameId, loaderId: p.loaderId });
        }
        this.reqs.set(key(scope, p.requestId), r);
        if (r.type === "Document") this.documents.set(p.requestId, r);
        return;
      }
      // A back/forward navigation that was not restored from the bfcache. It may
      // arrive before or after its navigation's request: joined in requests().
      case "Page.backForwardCacheNotUsed": {
        const p = params as {
          loaderId: string;
          frameId: string;
          notRestoredExplanations?: Array<{ type: string; reason: string }>;
        };
        if (this.mainFrameId === undefined || p.frameId !== this.mainFrameId) return;
        this.bfcacheMisses.set(
          p.loaderId,
          (p.notRestoredExplanations ?? []).map((e) => ({ reason: e.reason, type: e.type })),
        );
        return;
      }
      case "Network.responseReceived": {
        const p = params as {
          requestId: string;
          type?: string;
          response?: {
            mimeType?: string;
            fromDiskCache?: boolean;
            fromPrefetchCache?: boolean;
            fromServiceWorker?: boolean;
            serviceWorkerResponseSource?: string;
            protocol?: string;
            connectionReused?: boolean;
            connectionId?: number;
            status?: number;
            timing?: CdpResourceTiming;
            headers?: Record<string, unknown>;
          };
        };
        const r = this.find(scope, p.requestId);
        if (!r) return;
        if (p.type) r.type = p.type;
        if (p.response?.mimeType !== undefined) r.mimeType = p.response.mimeType;
        if (
          p.response?.fromDiskCache ||
          p.response?.fromPrefetchCache ||
          p.response?.fromServiceWorker
        )
          r.fromCache = true;
        if (p.response?.protocol) r.protocol = p.response.protocol;
        if (p.response?.connectionReused) r.connectionReused = true;
        if (p.response?.status !== undefined) r.status = p.response.status;
        if (p.response?.connectionId !== undefined) r.connectionId = p.response.connectionId;
        // A memory-cache hit's responseReceived carries the original load's
        // timing; any timing that starts before this request did is stale.
        if (
          p.response?.timing &&
          !this.servedFromMemory.has(r) &&
          p.response.timing.requestTime >= r.startMono - 0.001
        )
          r.timing = p.response.timing;
        if (p.response && this.headersFromThisRun(r, p.response)) {
          const serverTiming = parseServerTiming(p.response?.headers);
          if (serverTiming.length > 0) r.serverTiming = serverTiming;
          Object.assign(r, deliveryHeaders(p.response.headers));
        }
        return;
      }
      // memory-cache hits don't carry a response body; they fire this instead
      case "Network.requestServedFromCache": {
        const r = this.find(scope, (params as { requestId: string }).requestId);
        if (r) {
          r.fromCache = true;
          this.servedFromMemory.add(r);
        }
        return;
      }
      // the browser re-prioritised the request (an image found in the viewport)
      case "Network.resourceChangedPriority": {
        const p = params as { requestId: string; newPriority?: string };
        const r = this.find(scope, p.requestId);
        if (r && p.newPriority) r.priority = p.newPriority;
        return;
      }
      // a 103 Early Hints response (experimental CDP event: { requestId, headers })
      case "Network.responseReceivedEarlyHints": {
        const r = this.find(scope, (params as { requestId: string }).requestId);
        if (r) r.earlyHints = true;
        return;
      }
      case "Network.loadingFinished": {
        const p = params as {
          requestId: string;
          timestamp: number;
          encodedDataLength: number;
        };
        const r = this.find(scope, p.requestId);
        if (r) {
          r.endEpochMs = r.startEpochMs + (p.timestamp - r.startMono) * 1000;
          r.encoded = p.encodedDataLength;
        }
        return;
      }
      // A failed / aborted request (a fault's abort, a navigation cancelling an
      // in-flight fetch) never gets `loadingFinished`. Its failure time is kept
      // apart from `endEpochMs`: the request did not complete, but it is no
      // longer running either.
      case "Network.loadingFailed": {
        const p = params as { requestId: string; timestamp: number };
        const r = this.find(scope, p.requestId);
        if (r && r.endEpochMs == null) {
          r.failedEpochMs = r.startEpochMs + (p.timestamp - r.startMono) * 1000;
        }
        return;
      }
    }
  }

  /** Every request so far, in the order they were first sent. */
  requests(): NetReq[] {
    const out = [...this.reqs.values()];
    if (this.bfcacheMisses.size > 0) {
      for (const r of out) {
        const miss = r.mainFrame && r.loaderId !== undefined ? this.bfcacheMisses.get(r.loaderId) : undefined;
        if (miss) r.bfcacheNotUsed = miss;
      }
    }
    return out;
  }

  /**
   * Whether a response's headers come from this run's server, so its
   * Server-Timing describes this request. A memory-, disk- or prefetch-cache
   * hit replays the original load's headers, and so does a service worker
   * answering from Cache Storage or the HTTP cache (or from a source CDP did
   * not name). This is not `fromCache`, which marks every response that
   * skipped the network for the phase breakdown, service workers included.
   */
  private headersFromThisRun(
    r: NetReq,
    res: { fromDiskCache?: boolean; fromPrefetchCache?: boolean; fromServiceWorker?: boolean; serviceWorkerResponseSource?: string },
  ): boolean {
    if (this.servedFromMemory.has(r) || res.fromDiskCache || res.fromPrefetchCache) return false;
    if (res.fromServiceWorker) {
      return res.serviceWorkerResponseSource === "network" || res.serviceWorkerResponseSource === "fallback-code";
    }
    return true;
  }

  /** The request a CDP event's requestId names in `scope`. */
  lookup(scope: string, requestId: string): NetReq | undefined {
    return this.find(scope, requestId);
  }

  private find(scope: string, requestId: string): NetReq | undefined {
    return this.reqs.get(key(scope, requestId)) ?? this.documents.get(requestId);
  }
}

function key(scope: string, requestId: string): string {
  // sessionIds and requestIds never contain a space
  return `${scope} ${requestId}`;
}

/** The fields of a `requestWillBeSent.redirectResponse` read here. */
interface CdpRedirectResponse {
  statusText?: string;
  headers?: Record<string, unknown>;
}

/** A redirect Chrome made without asking the server: an HSTS upgrade, an extension's rewrite. */
function isInternalRedirect(res: CdpRedirectResponse): boolean {
  if (res.statusText === "Internal Redirect") return true;
  return Object.keys(res.headers ?? {}).some((k) => k.toLowerCase() === "non-authoritative-reason");
}

/** The caching and compression headers the network audit reads, values lowercased. */
function deliveryHeaders(
  headers: Record<string, unknown> | undefined,
): Pick<NetReq, "contentEncoding" | "cacheControl" | "cacheExpires" | "cacheValidator"> {
  const h = new Map<string, string>();
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (typeof v === "string") h.set(k.toLowerCase(), v.toLowerCase());
  }
  const contentEncoding = h.get("content-encoding");
  const cacheControl = h.get("cache-control");
  return {
    ...(contentEncoding !== undefined ? { contentEncoding } : {}),
    ...(cacheControl !== undefined ? { cacheControl } : {}),
    ...(h.has("expires") ? { cacheExpires: true as const } : {}),
    ...(h.has("etag") || h.has("last-modified") ? { cacheValidator: true as const } : {}),
  };
}

const NETWORK_EVENTS = [
  "Network.requestWillBeSent",
  "Network.responseReceived",
  "Network.requestServedFromCache",
  "Network.resourceChangedPriority",
  "Network.responseReceivedEarlyHints",
  "Network.loadingFinished",
  "Network.loadingFailed",
] as const;

export interface NetworkCapture {
  /** snapshot of every request so far (stops nothing) */
  requests(): NetReq[];
  /** stop listening, and leave the child targets (see startNetworkCapture) */
  stop(): Promise<void>;
  /** resolves once every answer read so far (`responseValues`) is in */
  settled(): Promise<void>;
}

export interface NetworkCaptureOptions {
  /**
   * Also record out-of-process iframes' requests, from their own targets
   * (./targets). Default true. Off, only the page's session is read: under
   * site isolation an OOPIF then shows as its document request alone.
   */
  childTargets?: boolean;
  /**
   * Called for each child target once its Network domain is on, before it
   * runs — for the session to apply the same emulation it applies to the page.
   */
  onChild?: (child: ChildTarget) => Promise<void>;
  /**
   * Read each small JSON answer to a Fetch / XHR (`Network.getResponseBody`)
   * and keep the hashes of its values (`NetReq.responseValueHashes`), for
   * the waterfall's data-flow check. Default true.
   */
  responseValues?: boolean;
}

/** Answers bigger than this on the wire (bytes) are not read for their values. */
export const RESPONSE_VALUES_MAX_BYTES = 64 * 1024;

/** Whether a finished request's answer is read for `responseValueHashes`. */
function readsValues(r: NetReq): boolean {
  return (
    (r.type === "Fetch" || r.type === "XHR") &&
    /json/i.test(r.mimeType ?? "") &&
    (r.encoded ?? 0) <= RESPONSE_VALUES_MAX_BYTES
  );
}

export async function startNetworkCapture(
  client: CDPSession,
  opts: NetworkCaptureOptions = {},
): Promise<NetworkCapture> {
  const recorder = new NetworkRecorder();
  const page = cdpEndpoint(client);
  const offs: Array<() => void> = [];
  const reading = new Set<Promise<void>>();
  // Read after loadingFinished: the body is complete, and the event names
  // the size the read is gated on.
  const readValues = (source: CdpEndpoint, scope: string, p: unknown) => {
    const requestId = (p as { requestId: string }).requestId;
    const r = recorder.lookup(scope, requestId);
    if (!r || !readsValues(r)) return;
    const read = (source.send("Network.getResponseBody", { requestId }) as Promise<{ body: string; base64Encoded: boolean }>)
      .then(({ body, base64Encoded }) => {
        const hashes = base64Encoded ? undefined : jsonValueHashes(body);
        if (hashes) r.responseValueHashes = hashes;
      })
      // evicted from the buffer, a target gone: the answer stays unread
      .catch(() => {})
      .finally(() => reading.delete(read));
    reading.add(read);
  };
  const listen = (source: CdpEndpoint, scope: string) => {
    for (const ev of NETWORK_EVENTS) {
      const fn = (p: unknown) => {
        recorder.handle(scope, ev, p);
        if (ev === "Network.loadingFinished" && opts.responseValues !== false) readValues(source, scope, p);
      };
      source.on(ev, fn);
      offs.push(() => source.off(ev, fn));
    }
  };
  listen(page, PAGE_SCOPE);
  await client.send("Network.enable");
  // Navigations: the main frame, and bfcache misses. A target without the Page
  // domain (a worker attached by CDP) still records its requests.
  const onBfcache = (p: unknown) => recorder.handle(PAGE_SCOPE, "Page.backForwardCacheNotUsed", p);
  page.on("Page.backForwardCacheNotUsed", onBfcache);
  offs.push(() => page.off("Page.backForwardCacheNotUsed", onBfcache));
  try {
    await client.send("Page.enable");
    const tree = (await client.send("Page.getFrameTree")) as { frameTree?: { frame?: { id?: string } } };
    const main = tree.frameTree?.frame?.id;
    if (main) recorder.setMainFrame(main);
  } catch {
    /* no Page domain on this target: no navigations, the network is still recorded */
  }

  let unsubscribe: (() => Promise<void>) | undefined;
  if (opts.childTargets !== false) {
    const seen = new Set<string>();
    unsubscribe = await childTargets(client).subscribe({
      attached: async (child) => {
        if (seen.has(child.sessionId)) return;
        seen.add(child.sessionId);
        listen(child, child.sessionId);
        await child.send("Network.enable");
        await opts.onChild?.(child);
      },
    });
  }

  let stopped = false;
  return {
    requests: () => recorder.requests(),
    async settled() {
      await Promise.all(reading);
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      for (const off of offs.splice(0)) off();
      await unsubscribe?.();
    },
  };
}

// ---------------------------------------------------------------------------
// Chrome trace capture (opt-in)
// ---------------------------------------------------------------------------

export async function startTrace(
  client: CDPSession,
  tracePath: string,
  cssStats: boolean = false,
  /** also trace blink.animations and keep its Animation events in memory (compositing) */
  animations: boolean = false,
): Promise<() => Promise<{ renderEvents: TraceEvent[]; animationEvents: TraceEvent[] }>> {
  // A heavy page emits tens-to-hundreds of MB of trace events. Holding them all
  // in a JS array and JSON.stringify-ing at the end peaks at 2x that in heap and
  // OOMs. Instead: stream every event straight to disk for the drilldown, and
  // keep in memory only the handful aggregation needs (Paint / GPUTask, used to
  // fill per-span paint/GPU). The drilldown reads the file when it needs the rest.
  const renderEvents: TraceEvent[] = [];
  const animationEvents: TraceEvent[] = [];
  const out = fs.createWriteStream(tracePath);
  out.write("[");
  let wroteAny = false;
  let writeError: Error | undefined;
  out.on("error", (err) => {
    writeError = err;
  });

  client.on("Tracing.dataCollected", (e) => {
    const p = e as unknown as { value: TraceEvent[] };
    const batch = p.value;
    // for-loop, NOT events.push(...batch): a single dataCollected batch can
    // exceed the spread-call argument limit (~120k) and throw RangeError, which
    // would lose the entire trace on exactly the heavy pages this is meant for.
    let chunk = "";
    for (let i = 0; i < batch.length; i++) {
      const ev = batch[i];
      chunk += (wroteAny ? "," : "") + JSON.stringify(ev);
      wroteAny = true;
      if (ev.ph === "X" && (ev.name === "Paint" || ev.name === "GPUTask")) {
        renderEvents.push(ev);
      } else if (animations && ev.name === "Animation") {
        animationEvents.push(ev);
      }
    }
    if (chunk) out.write(chunk);
  });
  await client.send("Tracing.start", {
    transferMode: "ReportEvents",
    categories: [
      "devtools.timeline",
      "disabled-by-default-devtools.timeline",
      "disabled-by-default-devtools.timeline.frame",
      "blink.user_timing",
      "loading",
      "latencyInfo",
      "v8.execute",
      "gpu",
      "disabled-by-default-v8.cpu_profiler",
      // per-selector style-recalc match stats (SelectorStats); opt-in, expensive
      ...(cssStats ? ["disabled-by-default-blink.debug"] : []),
      ...(animations ? [ANIMATION_CATEGORY] : []),
    ].join(","),
  });
  return async () => {
    const done = new Promise<void>((resolve) => {
      client.once("Tracing.tracingComplete", () => resolve());
    });
    await client.send("Tracing.end");
    await done;
    // close the JSON array and flush to disk before we read the file path back
    await new Promise<void>((resolve, reject) => {
      out.end("]", () => (writeError ? reject(writeError) : resolve()));
    });
    return { renderEvents, animationEvents };
  };
}

/** The trace category whose Animation events say why an animation was not composited. */
const ANIMATION_CATEGORY = "blink.animations";

/**
 * Trace blink.animations alone, for the compositing report when no full trace
 * runs. Its events are few, so they stay in memory. Undefined when tracing
 * cannot start (the browser is already tracing for someone else).
 */
export async function startAnimationTrace(client: CDPSession): Promise<(() => Promise<TraceEvent[]>) | undefined> {
  const events: TraceEvent[] = [];
  const onData = (e: unknown) => {
    for (const ev of (e as { value: TraceEvent[] }).value) if (ev.name === "Animation") events.push(ev);
  };
  client.on("Tracing.dataCollected", onData);
  try {
    await client.send("Tracing.start", { transferMode: "ReportEvents", categories: ANIMATION_CATEGORY });
  } catch {
    client.off("Tracing.dataCollected", onData);
    return undefined;
  }
  return async () => {
    const done = new Promise<void>((resolve) => client.once("Tracing.tracingComplete", () => resolve()));
    await client.send("Tracing.end");
    await done;
    client.off("Tracing.dataCollected", onData);
    return events;
  };
}

/** Compositing reasons are asked one layer at a time: a page with thousands of layers is sampled. */
const MAX_LAYERS_ASKED = 200;
/** How long to wait for the layer tree once a frame was forced. */
const LAYER_TREE_WAIT_MS = 1000;

/**
 * The current document's layer count and the compositing reasons of up to 200
 * of its layers (LayerTree domain). Undefined when the domain is unavailable
 * or no layer tree arrived.
 *
 * Read once, at the end, rather than watched: LayerTree.enable does not
 * survive a cross-process navigation, and it reports a tree only when a frame
 * is drawn, so a still page would report none. A 1x1 screenshot draws one.
 */
export async function readLayers(
  client: CDPSession,
): Promise<{ count: number; reasons: Record<string, number> } | undefined> {
  const target = cdpEndpoint(client);
  let onChange: ((e: { layers?: Array<{ layerId: string }> }) => void) | undefined;
  const tree = new Promise<Array<{ layerId: string }> | undefined>((resolve) => {
    // An event without `layers` means the tree did not change.
    onChange = (e) => {
      if (e.layers) resolve(e.layers);
    };
    target.on("LayerTree.layerTreeDidChange", onChange);
    setTimeout(() => resolve(undefined), LAYER_TREE_WAIT_MS);
  });
  try {
    await target.send("LayerTree.enable");
    await target.send("Page.captureScreenshot", { clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } }).catch(() => {});
    const layers = await tree;
    if (!layers) return undefined;
    const reasons: Record<string, number> = {};
    for (const l of layers.slice(0, MAX_LAYERS_ASKED)) {
      const r = (await target.send("LayerTree.compositingReasons", { layerId: l.layerId }).catch(() => undefined)) as
        | { compositingReasonIds?: string[] }
        | undefined;
      for (const id of r?.compositingReasonIds ?? []) reasons[id] = (reasons[id] ?? 0) + 1;
    }
    return { count: layers.length, reasons };
  } catch {
    return undefined;
  } finally {
    target.off("LayerTree.layerTreeDidChange", onChange!);
    await target.send("LayerTree.disable").catch(() => {});
  }
}
