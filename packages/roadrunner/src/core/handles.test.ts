import { describe, expectTypeOf, it } from "vitest";
import type {
  BrowserHandle,
  Capabilities,
  ConsoleEvent,
  GotoResult,
  PageCdp,
  PageErrorEvent,
  PageHandle,
  PageLoadOptions,
  RequestEvent,
  RequestFailedEvent,
  ResponseEvent,
} from "./index.js";

// These assertions are checked by `pnpm typecheck` (tsconfig.typecheck.json
// includes tests). The functions below are never called: a handle typed
// with `as` has no methods at runtime.

describe("PageHandle", () => {
  it("types each event's payload and returns an unsubscribe", () => {
    const check = (page: PageHandle) => {
      page.on("console", (e) => expectTypeOf(e).toEqualTypeOf<ConsoleEvent>());
      page.on("pageerror", (e) => expectTypeOf(e).toEqualTypeOf<PageErrorEvent>());
      page.on("request", (e) => expectTypeOf(e).toEqualTypeOf<RequestEvent>());
      page.on("requestfinished", (e) => expectTypeOf(e).toEqualTypeOf<RequestEvent>());
      page.on("requestfailed", (e) => expectTypeOf(e).toEqualTypeOf<RequestFailedEvent>());
      expectTypeOf<RequestFailedEvent["errorText"]>().toEqualTypeOf<string>();
      page.on("response", (e) => expectTypeOf(e).toEqualTypeOf<ResponseEvent>());
      expectTypeOf(page.on("close", () => {})).toEqualTypeOf<() => void>();
      // @ts-expect-error not a roadrunner page event
      page.on("dialog", () => {});
    };
    void check;
  });

  it("types goto, evaluate, screenshot without driver types", () => {
    const check = async (page: PageHandle) => {
      expectTypeOf(page.goto).parameter(1).toEqualTypeOf<PageLoadOptions | undefined>();
      expectTypeOf(await page.goto("about:blank")).toEqualTypeOf<GotoResult>();
      expectTypeOf(await page.evaluate(() => 1)).toEqualTypeOf<number>();
      expectTypeOf(await page.evaluate((s: string) => s.length, "abc")).toEqualTypeOf<number>();
      // @ts-expect-error the argument must match the function's parameter
      await page.evaluate((s: string) => s.length, 1);
      expectTypeOf(await page.screenshot()).toEqualTypeOf<Uint8Array>();
    };
    void check;
  });

  it("types native by the adapter's page type, and cdp as optional", () => {
    type FakePage = { readonly kind: "fake-page" };
    expectTypeOf<PageHandle<FakePage>["native"]>().toEqualTypeOf<FakePage>();
    expectTypeOf<PageHandle["native"]>().toEqualTypeOf<unknown>();
    expectTypeOf<PageHandle["cdp"]>().toEqualTypeOf<PageCdp | undefined>();
  });
});

describe("BrowserHandle", () => {
  it("opens pages typed by the adapter and exposes probed capabilities", () => {
    type FakeBrowser = { readonly kind: "fake-browser" };
    type FakePage = { readonly kind: "fake-page" };
    type B = BrowserHandle<FakeBrowser, FakePage>;
    expectTypeOf<ReturnType<B["newPage"]>>().toEqualTypeOf<Promise<PageHandle<FakePage>>>();
    expectTypeOf<B["native"]>().toEqualTypeOf<FakeBrowser>();
    expectTypeOf<B["capabilities"]>().toEqualTypeOf<Capabilities>();
    expectTypeOf<ReturnType<B["version"]>>().toEqualTypeOf<Promise<string>>();
  });
});
