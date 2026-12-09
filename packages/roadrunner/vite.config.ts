import { defineConfig } from "vite-plus";

// `vp lint src` settings (vp lint does not read .oxlintrc.json), the same as
// chaosbringer's: correctness rules as errors, type-aware rules off.
export default defineConfig({
  lint: {
    categories: { correctness: "error" },
    options: { typeAware: false, typeCheck: false },
  },
});
