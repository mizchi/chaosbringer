/**
 * Opening a browser: the spec, and the Session contract adapters implement.
 *
 * `bind` (serving the launched browser to other clients, e.g.
 * `playwright-cli attach`) is valid only with `launch`: a browser roadrunner
 * connected to belongs to someone else. The types enforce that for
 * TypeScript callers; {@link assertSessionSpec} enforces it for JS and JSON.
 */

import { RoadrunnerError } from "./errors.js";
import type { BrowserHandle } from "./handles.js";

export type Engine = "chromium" | "firefox" | "webkit";

export const ENGINES: readonly Engine[] = Object.freeze(["chromium", "firefox", "webkit"] as const);

/** The same shape as chaosbringer's bind options; the adapter picks the default title. */
export interface BindOptions {
  /** How clients name it (`playwright-cli attach <title>`). */
  readonly title?: string;
  /** Serve a web socket on this host instead of a named pipe. */
  readonly host?: string;
  /** Web socket port (0 = any free one). Implies a web socket. */
  readonly port?: number;
}

/** `true` for the defaults, a string for a title, or the options. */
export type BindSpec = boolean | string | BindOptions;

export interface LaunchSpec<LaunchOptions = Record<string, unknown>> {
  readonly engine: Engine;
  readonly mode: "launch";
  readonly headless?: boolean;
  /** Passed to the driver's launch; typed by the adapter. */
  readonly launchOptions?: LaunchOptions;
  readonly bind?: BindSpec;
  /** Only with `mode: "connect"`. */
  readonly endpoint?: never;
}

export interface ConnectSpec {
  /**
   * The protocol family to speak, not the product answering: a CDP endpoint
   * such as kitesurf connects as `"chromium"`. What actually answered is
   * reported by `Capabilities.engine` after the probe.
   */
  readonly engine: Engine;
  readonly mode: "connect";
  /** The endpoint to connect to (a CDP `http://` / `ws://` URL or a driver server URL). */
  readonly endpoint: string;
  readonly headless?: never;
  readonly launchOptions?: never;
  readonly bind?: never;
}

/** A closed spec: {@link assertSessionSpec} refuses unknown keys (top level and in `bind`), so a new field must be added to the validator. */
export type SessionSpec<LaunchOptions = Record<string, unknown>> = LaunchSpec<LaunchOptions> | ConnectSpec;

/** What every adapter's session provides. */
export interface Session<Browser extends BrowserHandle = BrowserHandle, LaunchOptions = Record<string, unknown>> {
  /**
   * Validates `spec` with {@link assertSessionSpec} before starting anything, so an
   * invalid spec throws a `RoadrunnerError` with code `"invalid-spec"`. Throws a
   * `MissingBrowserError` (see errors.ts) when the engine's browser is not installed.
   */
  openBrowser(spec: SessionSpec<LaunchOptions>): Promise<Browser>;
  /** Opens a browser, runs `fn`, and closes the browser whether `fn` resolves or throws. */
  withBrowser<T>(spec: SessionSpec<LaunchOptions>, fn: (browser: Browser) => Promise<T>): Promise<T>;
}

const MODES = ["launch", "connect"] as const;
const LAUNCH_ONLY = ["headless", "launchOptions", "bind"] as const;
const KNOWN_KEYS: readonly string[] = ["engine", "mode", "endpoint", ...LAUNCH_ONLY];
const BIND_KEYS: readonly string[] = ["title", "host", "port"];

/**
 * Refuses a spec no adapter should start a browser for, naming every problem.
 * The spec is closed: unknown keys (top level and in `bind`) are refused, so a new `SessionSpec` field
 * must also be added to this validator.
 */
export function assertSessionSpec(spec: unknown): asserts spec is SessionSpec<unknown> {
  const problems = sessionSpecProblems(spec);
  if (problems.length > 0) {
    throw new RoadrunnerError("invalid-spec", `invalid session spec: ${problems.join("; ")}`);
  }
}

function sessionSpecProblems(spec: unknown): string[] {
  if (typeof spec !== "object" || spec === null) return ["spec must be an object"];
  const s = spec as Record<string, unknown>;
  const problems: string[] = [];
  for (const k of Object.keys(s)) {
    if (!KNOWN_KEYS.includes(k)) problems.push(`unknown key ${k}`);
  }
  if (!ENGINES.includes(s.engine as Engine)) {
    problems.push(`engine ${shown(s.engine)} one of ${ENGINES.join(", ")}`);
  }
  if (s.mode === "connect") {
    if (typeof s.endpoint !== "string" || s.endpoint === "") problems.push("connect needs a non-empty endpoint");
    for (const key of LAUNCH_ONLY) {
      if (s[key] !== undefined) problems.push(`${key} is valid only with mode "launch"`);
    }
  } else if (s.mode === "launch") {
    if (s.endpoint !== undefined) problems.push('endpoint is valid only with mode "connect"');
    if (s.headless !== undefined && typeof s.headless !== "boolean") problems.push("headless must be a boolean");
    if (s.launchOptions !== undefined && !isPlainObject(s.launchOptions)) problems.push("launchOptions must be an object");
    if (s.bind !== undefined && !isBindSpec(s.bind)) {
      problems.push("bind must be a boolean, a title string or { title, host, port }");
    }
  } else {
    problems.push(`mode ${shown(s.mode)} one of ${MODES.join(", ")}`);
  }
  return problems;
}

function shown(v: unknown): string {
  if (v === undefined) return "is missing; use";
  let text: string | undefined;
  try {
    text = JSON.stringify(v);
  } catch {
    // bigint, circular
  }
  return `${text ?? (typeof v === "object" ? "an object" : `a ${typeof v}`)} is not`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBindSpec(value: unknown): boolean {
  if (typeof value === "boolean" || typeof value === "string") return true;
  if (!isPlainObject(value)) return false;
  if (Object.keys(value).some((k) => !BIND_KEYS.includes(k))) return false;
  const stringOrUndefined = (v: unknown) => v === undefined || typeof v === "string";
  return (
    stringOrUndefined(value.title) &&
    stringOrUndefined(value.host) &&
    (value.port === undefined || (Number.isInteger(value.port) && (value.port as number) >= 0 && (value.port as number) <= 65535))
  );
}
