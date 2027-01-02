import { describe, expect, it } from "vitest"
import { fetchDaemonAgentEnv } from "./contract-wiring.js"

const reply = (body: unknown, ok = true) => (async () => ({ ok, json: async () => body })) as unknown as typeof fetch

describe("fetchDaemonAgentEnv", () => {
  it("reads the count and the names the daemon reports", async () => {
    const out = await fetchDaemonAgentEnv(
      "http://127.0.0.1:1",
      async () => "tok",
      reply({ applied: [], stale: [], agentEnv: { mode: "observe", forced: true, count: 2, names: ["NPM_TOKEN", "E2B_API_KEY"] } }),
    )
    expect(out).toEqual({ mode: "observe", forced: true, count: 2, names: ["NPM_TOKEN", "E2B_API_KEY"] })
  })

  it("keeps forced absent when an older daemon does not report it", async () => {
    const out = await fetchDaemonAgentEnv(
      "http://127.0.0.1:1",
      async () => "tok",
      reply({ agentEnv: { mode: "observe", count: 1, names: ["NPM_TOKEN"] } }),
    )
    expect(out).toEqual({ mode: "observe", count: 1, names: ["NPM_TOKEN"] })
    expect(out).not.toHaveProperty("forced")
  })

  it("refuses anything that is not a list of variable names", async () => {
    const out = await fetchDaemonAgentEnv(
      "http://127.0.0.1:1",
      async () => "tok",
      reply({ agentEnv: { mode: "on", forced: false, count: 1, names: ["NPM_TOKEN=secret-value"] } }),
    )
    expect(out).toBeUndefined()
  })

  it("refuses an unknown mode or a count that does not match the names", async () => {
    const replyWith = (agentEnv: Record<string, unknown>) =>
      fetchDaemonAgentEnv("http://127.0.0.1:1", async () => "tok", reply({ agentEnv }))
    expect(await replyWith({ mode: "sometimes", forced: false, count: 1, names: ["NPM_TOKEN"] })).toBeUndefined()
    expect(await replyWith({ mode: "observe", forced: false, count: -1, names: [] })).toBeUndefined()
    expect(await replyWith({ mode: "observe", forced: false, count: 1.5, names: ["NPM_TOKEN"] })).toBeUndefined()
    expect(await replyWith({ mode: "observe", forced: false, count: 2, names: ["NPM_TOKEN"] })).toBeUndefined()
  })

  it("is absent for an older daemon, a refusal or no credential", async () => {
    expect(await fetchDaemonAgentEnv("http://x", async () => "t", reply({ applied: [], stale: [] }))).toBeUndefined()
    expect(await fetchDaemonAgentEnv("http://x", async () => "t", reply({}, false))).toBeUndefined()
    expect(await fetchDaemonAgentEnv("http://x", async () => undefined, reply({}))).toBeUndefined()
  })
})
