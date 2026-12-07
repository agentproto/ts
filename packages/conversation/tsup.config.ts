import { createTsupConfig } from "@agentproto/tooling/tsup/base"

export default createTsupConfig({
  banner: `/**
 * @agentproto/conversation
 * Ordered speech between agents: simultaneous rounds and speaking turns, one journal.
 */`,
  entry: {
    index: "src/index.ts",
  },
  format: ["esm"],
  splitting: false,
  dts: true,
  external: ["zod"],
  noExternal: [],
})
