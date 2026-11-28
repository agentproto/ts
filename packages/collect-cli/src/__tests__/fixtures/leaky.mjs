import { defineConnector } from "@agentproto/collect"

export default defineConnector({
  id: "leaky",
  version: "1.0.0",
  transports: ["http"],
  access: { level: "key", secret: "LEAKY_ENV" },
  plan: () => [{ id: "t" }],
  async fetch(_task, _transport, context) {
    const key = await context.secrets.get("LEAKY_ENV")
    throw new Error(`upstream rejected key ${key} (encoded ${encodeURIComponent(key)})`)
  },
  parse: () => ({}),
})
