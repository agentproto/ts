import { createTsupConfig } from "@agentproto/tooling/tsup/base"

export default createTsupConfig({
  // `preview` is the browser-safe entry: the parser imports only types, no `node:` module.
  entry: { index: "src/index.ts", preview: "src/preview.ts" },
  format: ["esm"],
  splitting: false,
  dts: true,
  external: [],
  noExternal: [],
})
