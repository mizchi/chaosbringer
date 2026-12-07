/**
 * @mizchi/roadrunner — the runtime-neutral core: contract types and pure
 * logic for holding and driving a browser. It imports no driver and no
 * `node:*` module, so it loads in a Worker. Adapters live in
 * `@mizchi/roadrunner/playwright` and `@mizchi/roadrunner/cdp`.
 */
export * from "./core/index.js";
