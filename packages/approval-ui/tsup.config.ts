import { createTsupConfig } from "@agentproto/tooling/tsup/base"

export default createTsupConfig({
  entry: { index: "src/index.ts", read: "src/read-entry.ts" },
  format: ["esm"],
  splitting: false,
  // dts emitted by `tsc -p tsconfig.build.json`.
  dts: false,
  external: ["react", "react/jsx-runtime"],
  noExternal: [],
})
