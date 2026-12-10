import { createTsupConfig } from "@agentproto/tooling/tsup/base"

export default createTsupConfig({
  banner: `/**
 * @agentproto/secrets v0.1.0-alpha
 * AIP-19 SECRETS.md \`defineSecrets\` reference implementation.
 */`,
  entry: {
    index: "src/index.ts",
    "manifest/index": "src/manifest/index.ts",
    "exposure/index": "src/exposure/index.ts",
    "seal/index": "src/seal/index.ts",
    "identity/index": "src/identity/index.ts",
    "pairing/index": "src/pairing/index.ts",
    "pairing/browser": "src/pairing/browser.ts",
    "v2/index": "src/v2/index.ts",
    "broker/index": "src/broker/index.ts",
    "provision/index": "src/provision/index.ts",
    "provision/recipe/index": "src/provision/recipe/index.ts",
    cli: "src/cli.ts",
  },
  format: ["esm"],
  splitting: true,
  dts: true,
  external: ["zod", "gray-matter", "@agentproto/doctype", "@agentproto/auth"],
  noExternal: [],
})
