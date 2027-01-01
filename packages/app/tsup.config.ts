import { createTsupConfig } from "@agentproto/tooling/tsup/base"

export default createTsupConfig({
  banner: `/**
 * @agentproto/app v0.1.0
 * Declare an agent + its workflows in one TS module (AIP-42 + AIP-15).
 */`,
  entry: { index: "src/index.ts", "install-notice": "src/install-notice.ts" },
  format: ["esm"],
  splitting: false,
  // dts emitted by `tsc -p tsconfig.build.json` instead — @mastra/core's
  // own .d.ts has generic-variance issues that break rollup-plugin-dts
  // even when marked external (same trick @agentproto/bridge uses).
  dts: false,
  external: [
    "@agentproto/agent",
    "@agentproto/workflow",
    "@agentproto/workspace",
    "@agentproto/bridge",
    "@mastra/core",
    "@mastra/core/agent",
    "gray-matter",
  ],
  noExternal: [],
})
