import { createTsupConfig } from "@agentproto/tooling/tsup/base"

export default createTsupConfig({
  banner: `/**
 * @agentproto/decision v0.1.0
 * The AIP-65 DECISION.md core.
 */`,
  entry: {
    index: "src/index.ts",
    core: "src/core.ts",
  },
  format: ["esm"],
  splitting: false,
  dts: true,
  external: ["gray-matter", "zod"],
  noExternal: [],
})
