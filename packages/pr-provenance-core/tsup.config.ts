import { createTsupConfig } from "@agentproto/tooling/tsup/base"

export default createTsupConfig({
  entry: {
    index: "src/index.ts",
    "pr-provenance": "src/pr-provenance.ts",
    "gh-buckets": "src/gh-buckets.ts",
    "gh-runner": "src/gh-runner.ts",
    "egress-meter": "src/egress-meter.ts",
  },
  format: ["esm"],
  splitting: false,
  dts: true,
  external: [],
  noExternal: [],
})
