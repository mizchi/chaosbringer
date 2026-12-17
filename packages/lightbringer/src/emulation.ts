import type { CacheMode, NetProfile } from "./defaults";

/** The run conditions a session sets on each target it records. */
export interface Emulation {
  cpuRate: number;
  netProfile: NetProfile | null;
  cache: CacheMode | null;
}

export interface CdpCommand {
  method: string;
  params: Record<string, unknown>;
}

/**
 * The commands that set a run's conditions on one target: the page's session,
 * and each out-of-process iframe's, which throttling set on the page does not
 * reach. Send them once the target's Network domain is on. A cold cache is not
 * here: clearing the HTTP cache is browser-wide, done once by the session.
 */
export function targetEmulation(e: Emulation): CdpCommand[] {
  const out: CdpCommand[] = [];
  if (e.cpuRate > 1) out.push({ method: "Emulation.setCPUThrottlingRate", params: { rate: e.cpuRate } });
  if (e.netProfile) {
    // emulateNetworkConditions has no packet loss. The by-rule command is kept
    // to lossy profiles: it is experimental, and the plain command has carried
    // every PERF_NET preset so far.
    out.push(
      e.netProfile.packetLoss
        ? {
            method: "Network.emulateNetworkConditionsByRule",
            params: { offline: false, matchedNetworkConditions: [{ urlPattern: "", ...e.netProfile }] },
          }
        : { method: "Network.emulateNetworkConditions", params: { offline: false, ...e.netProfile } },
    );
  }
  if (e.cache === "disabled") out.push({ method: "Network.setCacheDisabled", params: { cacheDisabled: true } });
  return out;
}
