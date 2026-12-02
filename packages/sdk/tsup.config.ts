import { createTsupConfig } from "@agentproto/tooling/tsup/base"

import { ENTRIES } from "./entries.mjs"

// Every @agentproto/* module is bundled: the SDK is the one published library,
// the packages it is built from stay internal. Everything else (third-party
// libraries, Node builtins) stays an import, declared in package.json, so a
// user's own zod / react / @mastra/core is the one the SDK runs against.
const THIRD_PARTY = /^(?!@agentproto\/)(?:@[^/]+\/)?[^./][^:]*$/

export default createTsupConfig({
  banner: `/**
 * @agentproto/sdk: build on agentproto. See README.md for the subpaths.
 */`,
  entry: ENTRIES,
  format: ["esm"],
  // Shared chunks: two subpaths that both use @agentproto/tool share ONE copy
  // (and its module state) instead of carrying one each.
  splitting: true,
  noExternal: [/^@agentproto\//],
  external: [THIRD_PARTY, /^node:/],
  // Declarations are bundled by scripts/build-dts.mjs (run after tsup), which
  // inlines the @agentproto/* types so a user's TypeScript never needs the
  // internal packages. tsup's own dts resolver ignores `exports` subpaths.
  dts: false,
})
