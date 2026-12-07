/**
 * What one connection can do, probed per connection.
 *
 * Every capability is yes / no / unknown, and unknown is never read as yes:
 * an engine or endpoint the probe could not ask (kitesurf over partial CDP,
 * a browser that refused the probe) must not be treated as supporting a
 * feature it may not have.
 */

/** A probed capability. `unknown` means the probe could not tell. */
export type Tri = "yes" | "no" | "unknown";

/** Where network requests can be intercepted on this connection. */
export type InterceptionPoint = "route" | "fetch-domain" | "none";

/** `PerformanceObserver.supportedEntryTypes` as read in a page of this connection. */
export type EntryTypesProbe =
  | { readonly status: "known"; readonly types: readonly string[] }
  | { readonly status: "unknown" };

export interface Capabilities {
  /** The engine the probe saw: "chromium", "firefox", "webkit", or another name an adapter reports (e.g. "kitesurf"). */
  readonly engine: string;
  readonly cdp: {
    readonly available: Tri;
    /** Per-domain results for the domains the probe asked about. A domain not listed is unknown. */
    readonly domains: Readonly<Record<string, Tri>>;
  };
  readonly performanceObserver: { readonly supportedEntryTypes: EntryTypesProbe };
  readonly interception: InterceptionPoint | "unknown";
}

/** The starting point of a probe: every capability unknown. */
export function unknownCapabilities(engine: string): Capabilities {
  return {
    engine,
    cdp: { available: "unknown", domains: {} },
    performanceObserver: { supportedEntryTypes: { status: "unknown" } },
    interception: "unknown",
  };
}

/** True only for `yes`. The one way callers should turn a {@link Tri} into a boolean. */
export function isYes(value: Tri): boolean {
  return value === "yes";
}

/** Whether a CDP domain is usable, given CDP's own availability. */
export function cdpDomainSupport(caps: Capabilities, domain: string): Tri {
  if (caps.cdp.available === "no") return "no";
  const probed: Tri = Object.hasOwn(caps.cdp.domains, domain) ? caps.cdp.domains[domain]! : "unknown";
  if (caps.cdp.available === "unknown") return probed === "no" ? "no" : "unknown";
  return probed;
}

/** Whether `PerformanceObserver` reports entries of `entryType` (e.g. "longtask"). */
export function entryTypeSupport(caps: Capabilities, entryType: string): Tri {
  const probe = caps.performanceObserver.supportedEntryTypes;
  if (probe.status === "unknown") return "unknown";
  return probe.types.includes(entryType) ? "yes" : "no";
}
