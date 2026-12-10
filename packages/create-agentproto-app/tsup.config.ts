import { readFileSync } from "node:fs"

import { createTsupConfig } from "@agentproto/tooling/tsup/base"

const sdkVersion: string = JSON.parse(
  readFileSync(new URL("../sdk/package.json", import.meta.url), "utf8"),
).version

export default createTsupConfig({
  banner: `#!/usr/bin/env node
/**
 * create-agentproto-app v0.1.0
 * Scaffold an agentproto agent app (Vite + TanStack ui/ + .agentproto shell).
 */`,
  entry: { index: "src/index.ts", scaffold: "src/scaffold.ts" },
  format: ["esm"],
  splitting: false,
  dts: true,
  external: ["gray-matter"],
  noExternal: [],
  define: { __SDK_VERSION_DEFINE__: JSON.stringify(sdkVersion) },
})
