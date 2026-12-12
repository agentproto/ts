import { createTsupConfig } from "@agentproto/tooling/tsup/base"

export default createTsupConfig({
  banner: `/**
 * @agentproto/model-host v0 (experimental)
 * Provider-neutral contract for hosting and serving models on rented compute.
 */`,
  entry: { index: "src/index.ts", testing: "src/testing.ts", installer: "src/installer.ts", launcher: "src/process-launcher.ts", artifacts: "src/artifacts.ts" },
  format: ["esm"],
  splitting: true,
  dts: true,
  external: [],
  noExternal: [],
})
