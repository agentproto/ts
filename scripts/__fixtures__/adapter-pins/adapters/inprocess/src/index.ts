export const inprocess = defineHarness({
  bin: "in-process",
  install: [{ method: "npm", package: "@agentproto/adapter-inprocess" }],
  version_check: {
    cmd: "npm view @mastra/core version",
    parse: "(\\d+\\.\\d+\\.\\d+)",
    range: ">=1.0.0 <2",
  },
})
