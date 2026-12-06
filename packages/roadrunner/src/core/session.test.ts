import { describe, expect, expectTypeOf, it } from "vitest";
import {
  assertSessionSpec,
  ENGINES,
  isRoadrunnerError,
  type BindSpec,
  type BrowserHandle,
  type ConnectSpec,
  type LaunchSpec,
  type Session,
  type SessionSpec,
} from "./index.js";

/** The message of the invalid-spec error `spec` is refused with. */
const refusal = (spec: unknown): string => {
  try {
    assertSessionSpec(spec);
  } catch (e) {
    if (isRoadrunnerError(e) && e.code === "invalid-spec") return e.message;
    throw e;
  }
  throw new Error("expected assertSessionSpec to refuse the spec");
};

describe("assertSessionSpec", () => {
  it("accepts a launch spec with only engine and mode", () => {
    expect(() => assertSessionSpec({ engine: "chromium", mode: "launch" })).not.toThrow();
  });

  it.each<BindSpec>([true, false, "agent", { title: "t", port: 0 }, { port: 65535 }])("accepts bind %j with launch", (bind) => {
    expect(() => assertSessionSpec({ engine: "webkit", mode: "launch", headless: true, bind })).not.toThrow();
  });

  it("accepts a connect spec with an endpoint", () => {
    expect(() => assertSessionSpec({ engine: "chromium", mode: "connect", endpoint: "http://127.0.0.1:9222" })).not.toThrow();
  });

  it("refuses bind with connect: only a launched browser can be served", () => {
    expect(refusal({ engine: "chromium", mode: "connect", endpoint: "ws://x", bind: true })).toBe(
      'roadrunner: invalid session spec: bind is valid only with mode "launch"',
    );
  });

  it("refuses headless and launchOptions with connect", () => {
    const message = refusal({ engine: "chromium", mode: "connect", endpoint: "ws://x", headless: false, launchOptions: {} });
    expect(message).toContain('headless is valid only with mode "launch"');
    expect(message).toContain('launchOptions is valid only with mode "launch"');
  });

  it("refuses connect without an endpoint", () => {
    expect(refusal({ engine: "chromium", mode: "connect", endpoint: "" })).toContain("connect needs a non-empty endpoint");
  });

  it("refuses an engine outside chromium, firefox, webkit", () => {
    expect(refusal({ engine: "chrome", mode: "launch" })).toContain('engine "chrome" is not one of chromium, firefox, webkit');
  });

  it("refuses an unknown mode", () => {
    expect(refusal({ engine: "firefox", mode: "attach" })).toContain('mode "attach" is not one of launch, connect');
  });

  it("refuses a bind that is not a boolean, a title or an options object", () => {
    expect(refusal({ engine: "chromium", mode: "launch", bind: 3 })).toContain("bind must be a boolean, a title string or { title, host, port }");
  });

  it("refuses an unknown top-level key: the spec is closed", () => {
    expect(refusal({ engine: "chromium", mode: "launch", headles: false })).toContain("unknown key headles");
  });

  it("refuses a malformed bind object and non-object launchOptions", () => {
    expect(refusal({ engine: "chromium", mode: "launch", bind: { port: "x" } })).toContain("bind must be");
    expect(refusal({ engine: "chromium", mode: "launch", bind: { port: -1 } })).toContain("bind must be");
    expect(refusal({ engine: "chromium", mode: "launch", bind: { port: 65536 } })).toContain("bind must be");
    expect(refusal({ engine: "chromium", mode: "launch", bind: { port: 1.5 } })).toContain("bind must be");
    expect(refusal({ engine: "chromium", mode: "launch", bind: { prot: 9222 } })).toContain("bind must be a boolean, a title string or { title, host, port }");
    expect(refusal({ engine: "chromium", mode: "launch", bind: ["t"] })).toContain("bind must be");
    expect(refusal({ engine: "chromium", mode: "launch", launchOptions: 5 })).toContain("launchOptions must be an object");
  });

  it("names an engine JSON cannot print instead of throwing a TypeError", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(refusal({ engine: circular, mode: "launch" })).toContain("engine an object is not one of");
    expect(refusal({ engine: 1n, mode: "launch" })).toContain("engine a bigint is not one of");
    expect(refusal({ engine: Symbol("x"), mode: "launch" })).toContain("engine a symbol is not one of");
  });

  it("refuses an endpoint with launch", () => {
    expect(refusal({ engine: "chromium", mode: "launch", endpoint: "ws://x" })).toContain('endpoint is valid only with mode "connect"');
  });

  it("refuses a non-boolean headless", () => {
    expect(refusal({ engine: "chromium", mode: "launch", headless: "yes" })).toContain("headless must be a boolean");
  });

  it("says when engine or mode is missing instead of printing undefined", () => {
    expect(refusal({ mode: "launch" })).toContain("engine is missing; use one of chromium, firefox, webkit");
    expect(refusal({ engine: "chromium" })).toContain("mode is missing; use one of launch, connect");
  });

  it("freezes ENGINES", () => {
    expect(Object.isFrozen(ENGINES)).toBe(true);
  });

  it("refuses a non-object", () => {
    expect(refusal(null)).toBe("roadrunner: invalid session spec: spec must be an object");
  });

  it("reports every problem at once", () => {
    const message = refusal({ engine: "chrome", mode: "connect" });
    expect(message).toContain('engine "chrome"');
    expect(message).toContain("connect needs a non-empty endpoint");
  });
});

describe("SessionSpec types", () => {
  it("allows bind only with launch", () => {
    const launch: SessionSpec = { engine: "chromium", mode: "launch", bind: true };
    // @ts-expect-error bind is valid only with launch
    const connect: SessionSpec = { engine: "chromium", mode: "connect", endpoint: "ws://x", bind: true };
    const wide = { engine: "chromium", mode: "connect", endpoint: "ws://x", bind: true } as const;
    // @ts-expect-error bind is valid only with launch (non-literal: depends on `bind?: never`)
    const viaVar: SessionSpec = wide;
    void launch;
    void connect;
    void viaVar;
    const launchWithEndpoint = { engine: "chromium", mode: "launch", endpoint: "ws://x" } as const;
    // @ts-expect-error endpoint is valid only with connect
    const viaEndpoint: SessionSpec = launchWithEndpoint;
    void viaEndpoint;
    expectTypeOf<LaunchSpec["bind"]>().toEqualTypeOf<BindSpec | undefined>();
    expectTypeOf<ConnectSpec["endpoint"]>().toEqualTypeOf<string>();
  });

  it("types launchOptions by the adapter's option type", () => {
    type Opts = { slowMo?: number };
    const ok: SessionSpec<Opts> = { engine: "firefox", mode: "launch", launchOptions: { slowMo: 10 } };
    // @ts-expect-error not an option of this adapter
    const bad: SessionSpec<Opts> = { engine: "firefox", mode: "launch", launchOptions: { nope: 1 } };
    void ok;
    void bad;
  });

  it("returns the adapter's browser handle from openBrowser and fn's result from withBrowser", () => {
    type B = BrowserHandle<{ readonly kind: "fake" }>;
    const check = async (session: Session<B>) => {
      expectTypeOf(await session.openBrowser({ engine: "chromium", mode: "launch" })).toEqualTypeOf<B>();
      expectTypeOf(await session.withBrowser({ engine: "chromium", mode: "launch" }, async () => 42)).toEqualTypeOf<number>();
    };
    void check;
  });
});
