import { defineConfig, type Options } from "tsup"

import { SURFACE_ENTRIES } from "./src/surface/entries"
import mainConfig from "./tsup.config"

// Public subpaths that re-export runtime entry points (and the decision
// primitive) so a consumer can import them from `@agentproto/cli` without a
// direct `@agentproto/runtime` dependency. Built in a second pass, after the
// main `tsup` run (see the `build` script):
//   - `clean: false` keeps the main pass's dist; running both configs in
//     one tsup call would race the main pass's clean against these outputs.
//   - `dts: false`: tsup's declaration bundler can't inline the runtime and
//     decision types (its resolver ignores package `exports`), so
//     scripts/emit-surface-types.mjs writes self-contained declarations next.
// `dev` (`tsup --watch`) runs only the main pass: after a clean, run `build`
// once to (re)generate these subpaths and dist/types.

// Same banner, externals and bundling rules as the main pass.
const main = mainConfig as Options

export default defineConfig({
  ...main,
  entry: SURFACE_ENTRIES,
  dts: false,
  clean: false,
  onSuccess: undefined,
})
