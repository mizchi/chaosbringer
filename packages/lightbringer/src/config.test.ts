import path from "node:path";
import { describe, expect, it } from "vitest";
import { sessionOptionsFromEnv } from "./config";
import { DEFAULT_SETTLE_TIMEOUT_MS, NET_PROFILES, cacheModeByName, netProfileByName, withPacketLoss } from "./defaults";

describe("sessionOptionsFromEnv", () => {
  it("defaults with an empty env", () => {
    const o = sessionOptionsFromEnv({});
    expect(o).toEqual({
      outDir: path.resolve("perf-results"),
      cpuRate: 1,
      netProfile: null,
      cache: null,
      cssStats: false,
      trace: false,
      coverage: false,
      memGc: false,
      heapProfile: false,
      softNavigations: false,
      compositing: false,
      settleTimeoutMs: DEFAULT_SETTLE_TIMEOUT_MS,
      assert: false,
    });
    expect(DEFAULT_SETTLE_TIMEOUT_MS).toBe(5000);
  });

  it("maps every PERF_* knob", () => {
    const o = sessionOptionsFromEnv({
      PERF_OUT_DIR: "/tmp/lb-out",
      PERF_CPU: "4",
      PERF_NET: "fast-3g",
      PERF_NET_LOSS: "2.5",
      PERF_CACHE: "disabled",
      PERF_TRACE: "1",
      PERF_COV: "1",
      PERF_MEM: "1",
      PERF_HEAP: "1",
      PERF_SOFTNAV: "1",
      PERF_COMPOSITING: "1",
      PERF_SETTLE_TIMEOUT: "1234",
      PERF_ASSERT: "1",
    });
    expect(o.outDir).toBe("/tmp/lb-out");
    expect(o.cpuRate).toBe(4);
    expect(o.netProfile).toEqual({ ...NET_PROFILES["fast-3g"], packetLoss: 2.5 });
    expect(o.cache).toBe("disabled");
    expect(o.trace).toBe(true);
    expect(o.cssStats).toBe(false);
    expect(o.coverage).toBe(true);
    expect(o.memGc).toBe(true);
    expect(o.heapProfile).toBe(true);
    expect(o.softNavigations).toBe(true);
    expect(o.compositing).toBe(true);
    expect(o.settleTimeoutMs).toBe(1234);
    expect(o.assert).toBe(true);
  });

  it("PERF_CSS implies a trace", () => {
    const o = sessionOptionsFromEnv({ PERF_CSS: "1" });
    expect(o.cssStats).toBe(true);
    expect(o.trace).toBe(true);
  });

  it("only exactly '1' enables a flag", () => {
    const o = sessionOptionsFromEnv({ PERF_TRACE: "true", PERF_MEM: "0" });
    expect(o.trace).toBe(false);
    expect(o.memGc).toBe(false);
  });

  it("is pure: reads only the env it is given", () => {
    const before = { ...process.env };
    process.env.PERF_CPU = "9";
    try {
      expect(sessionOptionsFromEnv({}).cpuRate).toBe(1);
      expect(sessionOptionsFromEnv().cpuRate).toBe(9);
    } finally {
      if (before.PERF_CPU === undefined) delete process.env.PERF_CPU;
      else process.env.PERF_CPU = before.PERF_CPU;
    }
  });
});

describe("netProfileByName", () => {
  it("resolves presets and rejects unknown / prototype keys", () => {
    expect(netProfileByName("4g")).toEqual(NET_PROFILES["4g"]);
    expect(netProfileByName("5g")).toBeNull();
    expect(netProfileByName("toString")).toBeNull();
    expect(netProfileByName(undefined)).toBeNull();
    expect(netProfileByName("")).toBeNull();
  });
});

describe("packet loss and cache mode", () => {
  it("adds packet loss to a preset, or to an unthrottled profile alone", () => {
    expect(withPacketLoss(NET_PROFILES["4g"]!, "10")).toEqual({ ...NET_PROFILES["4g"], packetLoss: 10 });
    expect(withPacketLoss(null, "10")).toEqual({ latency: 0, downloadThroughput: -1, uploadThroughput: -1, packetLoss: 10 });
    expect(sessionOptionsFromEnv({ PERF_NET_LOSS: "5" }).netProfile).toEqual({ latency: 0, downloadThroughput: -1, uploadThroughput: -1, packetLoss: 5 });
  });

  it("leaves the profile alone without a loss in (0, 100]", () => {
    for (const loss of [undefined, "", "0", "-1", "101", "abc"]) {
      expect(withPacketLoss(NET_PROFILES["4g"]!, loss)).toEqual(NET_PROFILES["4g"]);
      expect(withPacketLoss(null, loss)).toBeNull();
    }
  });

  it("resolves cache modes and rejects anything else", () => {
    expect(cacheModeByName("cold")).toBe("cold");
    expect(cacheModeByName("disabled")).toBe("disabled");
    for (const name of ["warm", "COLD", "toString", "", undefined]) expect(cacheModeByName(name)).toBeNull();
  });
});
