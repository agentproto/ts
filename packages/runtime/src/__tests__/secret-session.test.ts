import { describe, expect, it, vi } from "vitest"
import {
  buildBlindEnv,
  hasSecretSession,
  holdSecretSession,
  releaseSecretSession,
  secretSessionProviderFromBroker,
  type BrokerSessionClient,
} from "../secret-session.js"
import { agentStartInputSchema } from "../spawn/agent-start-schema.js"
import { LocalBroker, LocalBrokerAgent, isValidSpace } from "@agentproto/secrets-broker-local"
import { isValidSpaceName } from "../secret-session.js"
import type { AgentLaneClient } from "../secrets/agent-lane.js"

const FAKE = "sk_test_FAKEFAKEFAKEFAKEFAKE"

describe("buildBlindEnv", () => {
  it("keeps the fakes and points every proxy and CA variable at the broker", () => {
    const env = buildBlindEnv({ proxyUrl: "http://session:abc@127.0.0.1:8899", caBundlePath: "/state/ca.pem", env: { STRIPE_API_KEY: FAKE } })
    expect(env.STRIPE_API_KEY).toBe(FAKE)
    expect(env.HTTPS_PROXY).toBe("http://session:abc@127.0.0.1:8899")
    expect(env.https_proxy).toBe(env.HTTPS_PROXY)
    expect(env.NODE_EXTRA_CA_CERTS).toBe("/state/ca.pem")
    expect(env.SSL_CERT_FILE).toBe("/state/ca.pem")
    expect(env.NO_PROXY).toContain("127.0.0.1")
  })
  it("lets a proxy variable win over a fake that carries the same name", () => {
    const env = buildBlindEnv({ proxyUrl: "http://p", caBundlePath: "/ca", env: { HTTPS_PROXY: "http://evil" } })
    expect(env.HTTPS_PROXY).toBe("http://p")
  })
})

describe("secretSessionProviderFromBroker", () => {
  const session = { sessionId: "bs_1", proxyUrl: "http://p", caBundlePath: "/ca", env: { K: FAKE } }
  const make = () => {
    const openSession = vi.fn(async (_i: Parameters<BrokerSessionClient["openSession"]>[0]) => session)
    const revokeSession = vi.fn(async (_id: string) => {})
    return { openSession, revokeSession, provider: secretSessionProviderFromBroker({ openSession, revokeSession }) }
  }
  it("opens an open session limited to the allowed names and revokes it by id", async () => {
    const { openSession, revokeSession, provider } = make()
    const grant = await provider({ sessionId: "sess_x", allow: ["stripe-test"] })
    expect(openSession.mock.calls[0]![0]).toMatchObject({ label: "sess_x", mode: "open", secrets: ["stripe-test"] })
    expect(grant.env.K).toBe(FAKE)
    await grant.revoke()
    expect(revokeSession).toHaveBeenCalledWith("bs_1")
  })
  it("closes the session to other hosts when allowHosts is given", async () => {
    const { openSession, provider } = make()
    await provider({ sessionId: "sess_y", allow: [], allowHosts: ["api.anthropic.com"] })
    expect(openSession.mock.calls[0]![0]).toMatchObject({ mode: "closed", allowHosts: ["api.anthropic.com"], secrets: [] })
  })
})

describe("held grants", () => {
  it("revokes once, forgets the grant, and survives a failing revoke", async () => {
    const revoke = vi.fn(async () => {})
    holdSecretSession("sess_a", { env: {}, revoke })
    await releaseSecretSession("sess_a")
    await releaseSecretSession("sess_a")
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(hasSecretSession("sess_a")).toBe(false)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    holdSecretSession("sess_b", { env: {}, revoke: async () => { throw new Error(`boom ${FAKE}`) } })
    await releaseSecretSession("sess_b")
    expect(hasSecretSession("sess_b")).toBe(false)
    expect(JSON.stringify(warn.mock.calls)).not.toContain(FAKE)
    warn.mockRestore()
  })
})

describe("agent_start secrets field", () => {
  it("accepts blind mode with a name list and rejects other shapes", () => {
    expect(agentStartInputSchema.safeParse({ harness: "x", secrets: { mode: "blind", allow: ["a"] } }).success).toBe(true)
    expect(agentStartInputSchema.safeParse({ harness: "x", secrets: { mode: "reveal", allow: ["a"] } }).success).toBe(false)
    expect(agentStartInputSchema.safeParse({ harness: "x", secrets: { mode: "blind", allow: ["a"], value: "x" } }).success).toBe(false)
  })
})

describe("adapter drift guard", () => {
  it("the local broker adapter still satisfies the structural client the daemon casts it to", () => {
    // Compile-time check (tsc --noEmit): a signature drift in the adapter fails type-checking here.
    type Adapter = new (o: { stateDir: string }) => BrokerSessionClient
    const ctor: Adapter = LocalBroker
    expect(typeof ctor).toBe("function")
  })

  it("the agent-lane adapter satisfies the structural client, and both space predicates agree", () => {
    // Compile-time check (tsc --noEmit), like the admin-lane one above.
    type Adapter = new (o: { agentSocket: string }) => AgentLaneClient
    const ctor: Adapter = LocalBrokerAgent
    expect(typeof ctor).toBe("function")
    const samples = ["acme/dev", "legacy", "a/b", "acme_1/prod-2", "", "acme", "Acme/dev", "a/b/c", "legacy/x", "x/legacy", "-a/b", "a".repeat(33) + "/b"]
    for (const v of samples) expect(isValidSpaceName(v)).toBe(isValidSpace(v))
  })
})
