import { createTsupConfig } from "@agentproto/tooling/tsup/base"

export default createTsupConfig({
  banner: `/**
 * @agentproto/jury
 * Jury primitive: blind ballots, anonymised reveal, bounded debate, agreement.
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
