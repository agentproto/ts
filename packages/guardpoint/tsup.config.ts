import { createTsupConfig } from "@agentproto/tooling/tsup/base"

export default createTsupConfig({
  banner: `/**
 * @agentproto/guardpoint v0.1.0
 * Rules-pack loader and digest for the guardpoint profile.
 */`,
  entry: {
    index: "src/index.ts",
  },
  format: ["esm"],
  splitting: false,
  dts: true,
  external: ["yaml"],
  noExternal: [],
})
