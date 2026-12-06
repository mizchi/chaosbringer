import { describe, expect, it } from "vitest";
import { cdpDomainSupport, entryTypeSupport, isYes, unknownCapabilities, type Capabilities } from "./index.js";

const withCdp = (available: Capabilities["cdp"]["available"], domains: Record<string, "yes" | "no" | "unknown">): Capabilities => ({
  ...unknownCapabilities("chromium"),
  cdp: { available, domains },
});

describe("unknownCapabilities", () => {
  it("starts every capability as unknown, never yes", () => {
    const caps = unknownCapabilities("webkit");
    expect(caps).toEqual({
      engine: "webkit",
      cdp: { available: "unknown", domains: {} },
      performanceObserver: { supportedEntryTypes: { status: "unknown" } },
      interception: "unknown",
    });
  });
});

describe("isYes", () => {
  it("reads only yes as yes: unknown is not yes", () => {
    expect(isYes("yes")).toBe(true);
    expect(isYes("no")).toBe(false);
    expect(isYes("unknown")).toBe(false);
  });
});

describe("cdpDomainSupport", () => {
  it("is no for every domain when CDP is unavailable, whatever a domain claims", () => {
    expect(cdpDomainSupport(withCdp("no", { Network: "yes" }), "Network")).toBe("no");
  });
  it("is never yes while CDP itself is unknown", () => {
    expect(cdpDomainSupport(withCdp("unknown", { Network: "yes" }), "Network")).toBe("unknown");
    expect(cdpDomainSupport(withCdp("unknown", { Profiler: "no" }), "Profiler")).toBe("no");
  });
  it("is the probed value when CDP is available", () => {
    const caps = withCdp("yes", { Network: "yes", Profiler: "no" });
    expect(cdpDomainSupport(caps, "Network")).toBe("yes");
    expect(cdpDomainSupport(caps, "Profiler")).toBe("no");
  });
  it("is unknown for a domain the probe did not ask about, including Object prototype names", () => {
    const caps = withCdp("yes", { Network: "yes" });
    expect(cdpDomainSupport(caps, "Performance")).toBe("unknown");
    expect(cdpDomainSupport(caps, "toString")).toBe("unknown");
  });
});

describe("entryTypeSupport", () => {
  it("is unknown when supportedEntryTypes was not read", () => {
    expect(entryTypeSupport(unknownCapabilities("chromium"), "longtask")).toBe("unknown");
  });
  it("is yes or no once supportedEntryTypes is known", () => {
    const caps: Capabilities = {
      ...unknownCapabilities("firefox"),
      performanceObserver: { supportedEntryTypes: { status: "known", types: ["mark", "measure", "resource"] } },
    };
    expect(entryTypeSupport(caps, "resource")).toBe("yes");
    expect(entryTypeSupport(caps, "longtask")).toBe("no");
  });
});
