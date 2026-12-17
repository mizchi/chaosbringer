import { describe, expect, it } from "vitest";
import type { CDPSession, Page } from "playwright";
import { EMIT_BINDING, startSession } from "./session";

// A fake CDP client modelling Chromium's per-client binding set (no reference
// count): commands are applied in the order they are sent.
function fakeClient() {
  const bindings = new Set<string>();
  const log: string[] = [];
  const client = {
    on() {},
    off() {},
    async send(method: string, params?: { name?: string }) {
      log.push(method);
      if (method === "Runtime.addBinding" && params?.name) bindings.add(params.name);
      if (method === "Runtime.removeBinding" && params?.name) bindings.delete(params.name);
      if (method === "Performance.getMetrics") return { metrics: [] };
      return {};
    },
  };
  return { client: client as unknown as CDPSession, bindings, log };
}

// A page whose detach evaluate waits on a gate the test opens.
function gatedPage() {
  let openGate!: () => void;
  const gate = new Promise<void>((r) => (openGate = r));
  let markStarted!: () => void;
  const detachStarted = new Promise<void>((r) => (markStarted = r));
  const page = {
    on() {},
    off() {},
    coverage: undefined,
    url: () => "http://localhost/",
    isClosed: () => false,
    async addInitScript() {
      return { dispose: async () => {} };
    },
    async evaluate(fn: unknown) {
      if (String(fn).includes("detach")) {
        markStarted();
        await gate;
      }
      return null;
    },
  };
  return { page: page as unknown as Page, openGate, detachStarted };
}

describe("startSession binding teardown", () => {
  it("keeps the binding of a session started while the last one's detach is pending", async () => {
    const { client, bindings, log } = fakeClient();
    const { page, openGate, detachStarted } = gatedPage();
    const opts = { oopif: false, awaitPaint: false, installCollector: false };
    const a = await startSession(page, client, opts);
    expect(bindings.has(EMIT_BINDING)).toBe(true);

    // a is the last session on page and client: its finish() awaits the detach.
    const aDone = a.finish("a");
    await detachStarted;
    const b = await startSession(page, client, opts);
    openGate();
    await aDone;
    expect(log.filter((m) => m.includes("Binding"))).toEqual([
      "Runtime.addBinding",
      "Runtime.addBinding",
    ]);
    // b is still open: its binding must still be installed.
    expect(bindings.has(EMIT_BINDING)).toBe(true);

    // b, the client's last session now, removes it.
    await b.finish("b");
    expect(bindings.has(EMIT_BINDING)).toBe(false);
  });
});

describe("startSession cache modes", () => {
  const page = () =>
    ({
      on() {},
      off() {},
      coverage: undefined,
      url: () => "http://localhost/",
      isClosed: () => false,
      async addInitScript() {
        return { dispose: async () => {} };
      },
      async evaluate() {
        return null;
      },
    }) as unknown as Page;
  const opts = { oopif: false, awaitPaint: false, installCollector: false } as const;

  it("clears the browser cache once, before measuring, for a cold run", async () => {
    const { client, log } = fakeClient();
    const s = await startSession(page(), client, { ...opts, cache: "cold" });
    expect(log.filter((m) => m === "Network.clearBrowserCache")).toHaveLength(1);
    expect(log).not.toContain("Network.setCacheDisabled");
    await s.finish("cold");
  });

  it("disables the cache for a run with the cache disabled, and touches nothing by default", async () => {
    const a = fakeClient();
    const s = await startSession(page(), a.client, { ...opts, cache: "disabled" });
    expect(a.log).toContain("Network.setCacheDisabled");
    expect(a.log).not.toContain("Network.clearBrowserCache");
    await s.finish("disabled");
    const b = fakeClient();
    const t = await startSession(page(), b.client, opts);
    expect(b.log.filter((m) => m.includes("Cache"))).toEqual([]);
    await t.finish("default");
  });
});

describe("startSession heap sampling", () => {
  const page = () =>
    ({
      on() {},
      off() {},
      coverage: undefined,
      url: () => "http://localhost/",
      isClosed: () => false,
      async addInitScript() {
        return { dispose: async () => {} };
      },
      async evaluate() {
        return null;
      },
    }) as unknown as Page;
  const opts = { oopif: false, awaitPaint: false, installCollector: false } as const;
  const profile = {
    head: {
      callFrame: { functionName: "(root)", url: "", lineNumber: -1, columnNumber: -1, scriptId: "0" },
      selfSize: 0,
      id: 1,
      children: [
        { callFrame: { functionName: "leaky", url: "http://localhost/app.js", lineNumber: 2, columnNumber: 0, scriptId: "1" }, selfSize: 65536, id: 2, children: [] },
      ],
    },
    samples: [],
  };

  it("samples from start to finish, collects garbage before reading, and reports what stayed live", async () => {
    const { client, log } = fakeClient();
    type Send = (method: string, params?: { name?: string }) => Promise<unknown>;
    const raw = client as unknown as { send: Send };
    const send = raw.send.bind(raw);
    raw.send = async (method, params) =>
      method === "HeapProfiler.stopSampling" ? (log.push(method), { profile }) : send(method, params);
    const s = await startSession(page(), client, { ...opts, heapProfile: true });
    expect(log).toContain("HeapProfiler.startSampling");
    const { report } = await s.finish("heap");
    const stop = log.indexOf("HeapProfiler.stopSampling");
    expect(log.lastIndexOf("HeapProfiler.collectGarbage", stop)).toBeGreaterThan(log.indexOf("HeapProfiler.startSampling"));
    expect(report.heapProfile).toEqual({
      samplingIntervalBytes: 32768,
      totalKB: 64,
      top: [{ function: "leaky", url: "http://localhost/app.js", line: 3, column: 1, selfKB: 64 }],
    });
  });

  it("does not touch the heap profiler unless asked", async () => {
    const { client, log } = fakeClient();
    const s = await startSession(page(), client, opts);
    const { report } = await s.finish("no-heap");
    expect(log.filter((m) => m.startsWith("HeapProfiler."))).toEqual([]);
    expect(report).not.toHaveProperty("heapProfile");
  });
});
