import { defineConfig, type Options } from "tsup"

import { SURFACE_ENTRIES } from "./src/surface/entries"
import mainConfig from "./tsup.config"

// Public subpaths that re-export runtime entry points (and the decision
// primitive) so a consumer can import them from `@agentproto/cli` without a
// direct `@agentproto/runtime` dependency. Built in a second pass, after the
// main `tsup` run (see the `build` script), for two reasons:
//   - their declarations must be self-contained: `resolve` inlines the
//     runtime and decision types instead of leaving an
//     `import ... from "@agentproto/runtime/..."` the consumer can't resolve.
//     The main pass keeps its existing, unresolved declarations.
//   - `clean: false` keeps the main pass's dist; running both configs in
//     one tsup call would race the main pass's clean against these outputs.

// Same banner, externals and bundling rules as the main pass.
const main = mainConfig as Options

export default defineConfig({
  ...main,
  entry: SURFACE_ENTRIES,
  dts: {
    entry: SURFACE_ENTRIES,
    resolve: ["@agentproto/runtime", "@agentproto/decision"],
  },
  clean: false,
  onSuccess: undefined,
})
