import { describe, expect, it } from "vitest";
import { targetEmulation } from "./emulation";
import { NET_PROFILES } from "./defaults";

// The commands that set a run's conditions on one target: the page's session
// and every out-of-process iframe's get the same list.

describe("targetEmulation", () => {
  it("sends nothing by default", () => {
    expect(targetEmulation({ cpuRate: 1, netProfile: null, cache: null })).toEqual([]);
  });

  it("throttles the CPU and the network with the plain command when no packet is lost", () => {
    expect(targetEmulation({ cpuRate: 4, netProfile: NET_PROFILES["4g"]!, cache: null })).toEqual([
      { method: "Emulation.setCPUThrottlingRate", params: { rate: 4 } },
      { method: "Network.emulateNetworkConditions", params: { offline: false, ...NET_PROFILES["4g"] } },
    ]);
  });

  it("applies packet loss to every request through conditions by rule", () => {
    const profile = { ...NET_PROFILES["4g"]!, packetLoss: 10 };
    expect(targetEmulation({ cpuRate: 1, netProfile: profile, cache: null })).toEqual([
      {
        method: "Network.emulateNetworkConditionsByRule",
        params: { offline: false, matchedNetworkConditions: [{ urlPattern: "", ...profile }] },
      },
    ]);
  });

  it("bypasses the HTTP cache on the target when the cache is disabled", () => {
    expect(targetEmulation({ cpuRate: 1, netProfile: null, cache: "disabled" })).toEqual([
      { method: "Network.setCacheDisabled", params: { cacheDisabled: true } },
    ]);
  });

  it("leaves a cold cache to the session: clearing it is browser-wide, not per target", () => {
    expect(targetEmulation({ cpuRate: 1, netProfile: null, cache: "cold" })).toEqual([]);
  });
});
