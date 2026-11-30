import { createTsupConfig } from "@agentproto/tooling/tsup/base"

export default createTsupConfig({
  entry: { index: "src/index.ts" },
  format: ["esm"],
  dts: true,
  external: ["pg", "@agentproto/wallet", "@agentproto/billing"],
})
