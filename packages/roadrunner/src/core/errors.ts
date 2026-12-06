/**
 * The errors roadrunner throws.
 *
 * `code` is what a caller branches on; the message always starts with
 * `roadrunner: `. Recognise them with {@link isRoadrunnerError} rather than
 * `instanceof`: chaosbringer and lightbringer can each resolve their own copy
 * of roadrunner, and a class from one copy is not `instanceof` the other's.
 */

export type RoadrunnerErrorCode =
  /** The engine's browser binary is not installed. See {@link MissingBrowserError}. */
  | "missing-browser"
  /** A session spec was refused before any browser was started. */
  | "invalid-spec";

/** A process-wide brand, shared by every copy of this package. */
const BRAND = Symbol.for("@mizchi/roadrunner/error");

export class RoadrunnerError extends Error {
  readonly code: RoadrunnerErrorCode;

  constructor(code: RoadrunnerErrorCode, message: string, options?: { cause?: unknown }) {
    super(`roadrunner: ${message}`, options);
    this.name = "RoadrunnerError";
    this.code = code;
    Object.defineProperty(this, BRAND, { value: true });
  }
}

/**
 * The browser for `engine` is not installed. `hint` is the adapter's fix,
 * e.g. "Run: npx playwright install chromium"; the core does not know which
 * driver installs what.
 */
export class MissingBrowserError extends RoadrunnerError {
  readonly engine: string;
  readonly hint: string;

  constructor(init: { engine: string; hint: string; cause?: unknown }) {
    super("missing-browser", `no ${init.engine} browser is installed. ${init.hint}`, "cause" in init ? { cause: init.cause } : undefined);
    this.name = "MissingBrowserError";
    this.engine = init.engine;
    this.hint = init.hint;
  }
}

/**
 * True for an error thrown by any copy of roadrunner (they share a global brand).
 * An error from another copy may carry a `code` this copy does not list yet, so
 * a `switch (e.code)` must keep a default branch rather than assert `never`.
 */
export function isRoadrunnerError(e: unknown): e is RoadrunnerError {
  return e instanceof Error && (e as unknown as Record<symbol, unknown>)[BRAND] === true;
}

export function isMissingBrowserError(e: unknown): e is MissingBrowserError {
  if (!isRoadrunnerError(e) || e.code !== "missing-browser") return false;
  const { engine, hint } = e as Partial<MissingBrowserError>;
  return typeof engine === "string" && typeof hint === "string";
}
