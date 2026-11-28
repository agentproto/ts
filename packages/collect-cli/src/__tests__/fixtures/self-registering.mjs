import { defineConnector, registerConnector } from "@agentproto/collect"

export const selfreg = registerConnector(
  defineConnector({
    id: "selfreg",
    version: "1",
    transports: ["http"],
    plan: () => [],
    fetch: async () => ({ raws: [] }),
    parse: () => ({}),
  }),
)
