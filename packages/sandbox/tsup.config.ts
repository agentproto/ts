import { createTsupConfig } from "@agentproto/tooling/tsup/base"

export default createTsupConfig({
  banner: `/**
 * @agentproto/sandbox v0.1.0-alpha
 * AIP-36 SANDBOX.md \`defineSandbox\` reference implementation.
 */`,
  entry: {
    index: "src/index.ts",
    "manifest/index": "src/manifest/index.ts",
    conformance: "src/conformance.ts",
  },
  format: ["esm"],
  splitting: true,
  dts: true,
  external: [
    "zod",
    "gray-matter",
    "@agentproto/doctype",
    "@agentproto/secrets",
    "@agentproto/secrets/exposure",
    "@agentproto/worktree",
    "@agentproto/workflow-runtime",
    "vitest",
  ],
  noExternal: [],
})
