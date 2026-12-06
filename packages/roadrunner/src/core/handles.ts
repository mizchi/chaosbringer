/**
 * The two handles every adapter returns: a browser and a page.
 *
 * Small on purpose (shape A of the design): what callers need everywhere is
 * here, and anything driver-specific stays reachable through `native`, typed
 * by the adapter's generic parameter, so this module never imports a driver.
 */

import type { Capabilities } from "./capabilities.js";

export interface Viewport {
  readonly width: number;
  readonly height: number;
}

export type ColorScheme = "light" | "dark" | "no-preference";

export type WaitUntil = "commit" | "domcontentloaded" | "load" | "networkidle";

/** How to load a page (the design's Open). There is no HAR option. */
export interface PageLoadOptions {
  readonly waitUntil?: WaitUntil;
  /** Milliseconds. */
  readonly timeout?: number;
  readonly colorScheme?: ColorScheme;
  readonly locale?: string;
  readonly viewport?: Viewport;
}

/** Options for the isolated context `BrowserHandle.newPage` opens. */
export interface ContextOptions {
  /** `null` disables the fixed viewport where the engine allows it. */
  readonly viewport?: Viewport | null;
  readonly locale?: string;
  readonly colorScheme?: ColorScheme;
}

export interface GotoResult {
  /** The page URL after navigation (redirects followed). */
  readonly url: string;
  /** The main document's HTTP status; `null` when there was no network response (about:blank, same-document). */
  readonly status: number | null;
}

export interface ScreenshotOptions {
  readonly fullPage?: boolean;
  readonly type?: "png" | "jpeg";
}

export interface ConsoleEvent {
  /** "log", "error", "warning", ... as the engine names it. */
  readonly type: string;
  readonly text: string;
}

export interface PageErrorEvent {
  readonly message: string;
  readonly stack?: string;
}

export interface RequestEvent {
  /** Adapter-assigned, unique per page, the same across request / response / finished / failed. */
  readonly requestId: string;
  readonly url: string;
  readonly method: string;
  /** "document", "script", "fetch", ... as the engine names it. */
  readonly resourceType: string;
}

export interface RequestFailedEvent extends RequestEvent {
  readonly errorText: string;
}

export interface ResponseEvent {
  readonly requestId: string;
  readonly url: string;
  readonly status: number;
}

export interface PageEventMap {
  console: ConsoleEvent;
  pageerror: PageErrorEvent;
  request: RequestEvent;
  requestfinished: RequestEvent;
  requestfailed: RequestFailedEvent;
  response: ResponseEvent;
  close: void;
}

export type PageEventName = keyof PageEventMap;

/** CDP domains more than one caller enables on the same page (chaosbringer's `pageCdp`). */
export type CdpDomain = "Network" | "Performance" | "Profiler";

/** The slice of a CDP session callers use. */
export interface CdpSessionLike {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, handler: (params: unknown) => void): void;
  off(event: string, handler: (params: unknown) => void): void;
}

/** One shared CDP session per page; each domain is enabled once. */
export interface PageCdp {
  /** Opened on first use, then the same session for the page's lifetime. */
  session(): Promise<CdpSessionLike>;
  /** Idempotent per domain. A failed enable is not remembered, so a later call retries. */
  enable(domain: CdpDomain): Promise<void>;
}

export interface PageHandle<NativePage = unknown> {
  goto(url: string, options?: PageLoadOptions): Promise<GotoResult>;
  /** Runs `fn` in the page. A string is evaluated as an expression. */
  evaluate<R>(fn: string | (() => R | Promise<R>)): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  /** Runs before any page script on every navigation of this page. */
  addInitScript(script: string | (() => unknown)): Promise<void>;
  screenshot(options?: ScreenshotOptions): Promise<Uint8Array>;
  setViewport(viewport: Viewport): Promise<void>;
  /** Subscribes to a page event; call the returned function to unsubscribe. */
  on<E extends PageEventName>(event: E, handler: (payload: PageEventMap[E]) => void): () => void;
  close(): Promise<void>;
  /** The driver's own page object, for anything this contract does not cover. */
  readonly native: NativePage;
  /** Present only where the connection speaks CDP. */
  readonly cdp?: PageCdp;
}

export interface BrowserHandle<NativeBrowser = unknown, NativePage = unknown> {
  /** Opens a page in a new isolated context. */
  newPage(options?: ContextOptions): Promise<PageHandle<NativePage>>;
  version(): Promise<string>;
  /** Probed once for this connection. */
  readonly capabilities: Capabilities;
  close(): Promise<void>;
  /** The driver's own browser object. */
  readonly native: NativeBrowser;
}
