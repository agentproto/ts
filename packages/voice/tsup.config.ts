import { createTsupConfig } from "@agentproto/tooling/tsup/base"

export default createTsupConfig({
  banner: `/**
 * @agentproto/voice
 * AIP-VOICE VOICE: provider contracts, registry, VoiceSession with realtime and cascade engines.
 */`,
  entry: {
    index: "src/index.ts",
    defaults: "src/defaults.ts",
    text: "src/text/index.ts",
    testing: "src/testing/index.ts",
    transport: "src/transport/index.ts",
    client: "src/transport/client-index.ts",
  },
  format: ["esm"],
  splitting: true,
  dts: true,
  external: [],
  noExternal: [],
})
