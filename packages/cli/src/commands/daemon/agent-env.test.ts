import { describe, expect, it } from "vitest"
import { fetchDaemonAgentEnv } from "./contract-wiring.js"

const reply = (body: unknown, ok = true) => (async () => ({ ok, json: async () => body })) as unknown as typeof fetch

describe("fetchDaemonAgentEnv", () => {
  it("reads the count and the names the daemon reports", async () => {
    const out = await fetchDaemonAgentEnv(
      "http://127.0.0.1:1",
      async () => "tok",
      reply({ applied: [], stale: [], agentEnv: { mode: "observe", count: 2, names: ["NPM_TOKEN", "E2B_API_KEY"] } }),
    )
    expect(out).toEqual({ mode: "observe", count: 2, names: ["NPM_TOKEN", "E2B_API_KEY"] })
  })

  it("refuses anything that is not a list of variable names", async () => {
    const out = await fetchDaemonAgentEnv(
      "http://127.0.0.1:1",
      async () => "tok",
      reply({ agentEnv: { mode: "on", count: 1, names: ["NPM_TOKEN=secret-value"] } }),
    )
    expect(out).toBeUndefined()
  })

  it("is absent for an older daemon, a refusal or no credential", async () => {
    expect(await fetchDaemonAgentEnv("http://x", async () => "t", reply({ applied: [], stale: [] }))).toBeUndefined()
    expect(await fetchDaemonAgentEnv("http://x", async () => "t", reply({}, false))).toBeUndefined()
    expect(await fetchDaemonAgentEnv("http://x", async () => undefined, reply({}))).toBeUndefined()
  })
})
