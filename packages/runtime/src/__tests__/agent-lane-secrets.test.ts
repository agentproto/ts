/**
 * Agent-lane `agent_start.secrets`: spaces validation, default spaces from the
 * daemon-local config, revoke at session end, and nothing handed to a session
 * that did not ask. The broker is a stub; "fake" values are not credentials.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { spawnAgentSession, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"
import { cdContractLine } from "../agents-md.js"
import {
  hasSecretSession,
  isValidSpaceName,
  releaseSecretSession,
  secretsInputSchema,
  type SecretSessionProvider,
} from "../secret-session.js"
import {
  agentLaneEnabled,
  defaultSpacesFromConfig,
  resolveSecretSpaces,
  secretSessionProviderFromAgentLane,
  type AgentLaneClient,
} from "../secrets/agent-lane.js"

const FAKE = "sk_test_FAKEFAKEFAKEFAKEFAKE"
const CANARY = "REAL-VALUE-CANARY-4d2e90aa"

describe("secrets input schema", () => {
  it("accepts names, spaces, a default marker, or both; refuses empty and malformed", () => {
    const ok = (v: unknown) => secretsInputSchema.safeParse(v).success
    expect(ok({ mode: "blind", allow: ["a"] })).toBe(true)
    expect(ok({ mode: "blind", spaces: ["acme/dev"] })).toBe(true)
    expect(ok({ mode: "blind", spaces: "default" })).toBe(true)
    expect(ok({ mode: "blind", allow: [], spaces: ["acme/dev", "legacy"] })).toBe(true)
    expect(ok({ mode: "blind" })).toBe(false)
    expect(ok({ mode: "blind", spaces: [] })).toBe(false)
    expect(ok({ mode: "blind", spaces: ["Acme/dev"] })).toBe(false)
    expect(ok({ mode: "blind", spaces: ["acme/dev/api"] })).toBe(false)
    expect(ok({ mode: "blind", spaces: "everything" })).toBe(false)
    expect(ok({ mode: "blind", spaces: ["acme/dev"], extra: 1 })).toBe(false)
    expect(isValidSpaceName("acme/legacy")).toBe(false)
  })
})

describe("default spaces table", () => {
  const cfg = { secrets: { defaultSpaces: { "my-ws": ["acme/dev"], bad: ["NOPE"] } } }
  it("reads a workspace entry from the local config and ignores anything malformed", () => {
    expect(defaultSpacesFromConfig(cfg, "my-ws")).toEqual(["acme/dev"])
    expect(defaultSpacesFromConfig(cfg, "other")).toBeUndefined()
    expect(defaultSpacesFromConfig(cfg, "bad")).toBeUndefined()
    expect(defaultSpacesFromConfig(cfg, undefined)).toBeUndefined()
    expect(defaultSpacesFromConfig({}, "my-ws")).toBeUndefined()
    expect(defaultSpacesFromConfig(cfg, "__proto__")).toBeUndefined()
  })
  it("flag is off unless explicitly set", () => {
    expect(agentLaneEnabled({})).toBe(false)
    expect(agentLaneEnabled({ AGENTPROTO_SECRETS_AGENT_LANE: "0" })).toBe(false)
    expect(agentLaneEnabled({ AGENTPROTO_SECRETS_AGENT_LANE: "1" })).toBe(true)
  })
  it("resolves per provider capability", async () => {
    const lane = secretSessionProviderFromAgentLane({} as AgentLaneClient)
    const admin: SecretSessionProvider = async () => ({ env: {}, revoke: async () => {} })
    expect(await resolveSecretSpaces(undefined, admin, async () => undefined)).toEqual({ ok: true })
    expect(await resolveSecretSpaces(["acme/dev"], admin, async () => undefined)).toMatchObject({ ok: false, code: "secrets_spaces_unsupported" })
    expect(await resolveSecretSpaces(["acme/dev", "acme/dev"], lane, async () => undefined)).toEqual({ ok: true, spaces: ["acme/dev"] })
    expect(await resolveSecretSpaces("default", lane, async () => ["acme/dev"])).toEqual({ ok: true, spaces: ["acme/dev"] })
    expect(await resolveSecretSpaces("default", lane, async () => undefined)).toMatchObject({ ok: false, code: "secrets_spaces_unresolved" })
  })
})

describe("agent-lane provider", () => {
  it("opens through the agent client, returns fakes plus proxy env, and revokes", async () => {
    const open = vi.fn(async () => ({
      sessionId: "s1",
      proxyUrl: "http://session:s1@127.0.0.1:8899",
      caBundlePath: "/tmp/ca.pem",
      env: { STRIPE_API_KEY: FAKE },
    }))
    const revokeSession = vi.fn(async () => {})
    const provider = secretSessionProviderFromAgentLane({ openSession: open, revokeSession })
    const grant = await provider({ sessionId: "agp-1", allow: ["acme/dev/X"], spaces: ["acme/dev"] })
    expect(open).toHaveBeenCalledWith({ label: "agp-1", spaces: ["acme/dev"], secrets: ["acme/dev/X"] })
    expect(grant.env.STRIPE_API_KEY).toBe(FAKE)
    expect(grant.env.HTTPS_PROXY).toBe("http://session:s1@127.0.0.1:8899")
    expect(grant.env.SSL_CERT_FILE).toBe("/tmp/ca.pem")
    await grant.revoke()
    expect(revokeSession).toHaveBeenCalledWith("s1")
  })
})

describe("agent_start secrets on the agent lane", () => {
  let dir: string
  let home: string
  let registry: SessionsRegistry
  let deps: SpawnAgentSessionDeps
  let revoke: ReturnType<typeof vi.fn>
  let provider: ReturnType<typeof vi.fn>
  let started: Array<Record<string, unknown>>
  const savedHome = process.env.AGENTPROTO_HOME

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agp-lane-spawn-"))
    home = await mkdtemp(join(tmpdir(), "agp-lane-home-"))
    process.env.AGENTPROTO_HOME = home
    await writeFile(join(home, "config.json"), JSON.stringify({ secrets: { defaultSpaces: { "my-ws": ["acme/dev"] } } }))
    started = []
    revoke = vi.fn(async () => {})
    const lane = secretSessionProviderFromAgentLane({
      openSession: async () => ({ sessionId: "s1", proxyUrl: "http://session:s1@127.0.0.1:1", caBundlePath: "/ca.pem", env: { A_KEY: FAKE } }),
      revokeSession: revoke as unknown as (id: string) => Promise<void>,
    })
    provider = vi.fn(lane)
    ;(provider as unknown as SecretSessionProvider).supportsSpaces = true
    registry = createSessionsRegistry({ persist: false })
    deps = {
      registry,
      openSecretSession: provider as unknown as SecretSessionProvider,
      resolveAgentAdapter: async () => ({
        commandPreview: "mock",
        startSession: (async (opts: Record<string, unknown>): Promise<AgentSessionLike> => {
          started.push(opts)
          return { sessionId: "x", async *send() {}, async cancel() {}, async close() {} }
        }) as unknown as (opts: unknown) => Promise<AgentSessionLike>,
      }),
      resolveAgentsMd: async () => ({ mode: "absent", contractLine: cdContractLine }),
      resolveWorkspaceRules: async () => ({}),
    }
  })
  afterEach(async () => {
    registry.shutdown()
    if (savedHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = savedHome
    await Promise.all([dir, home].map(d => rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })))
  })

  it("passes explicit spaces to the provider and revokes at session end", async () => {
    const r = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, secrets: { mode: "blind", spaces: ["acme/dev"] } })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(provider).toHaveBeenCalledWith({ sessionId: r.descriptor.id, allow: [], spaces: ["acme/dev"] })
    expect((started[0]!.env as Record<string, string>).A_KEY).toBe(FAKE)
    expect(hasSecretSession(r.descriptor.id)).toBe(true)
    await releaseSecretSession(r.descriptor.id)
    expect(revoke).toHaveBeenCalledWith("s1")
    expect(hasSecretSession(r.descriptor.id)).toBe(false)
  })

  it("resolves `default` from the daemon-local config for the named workspace", async () => {
    const r = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, workspaceSlug: "my-ws", secrets: { mode: "blind", spaces: "default" } })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(provider).toHaveBeenCalledWith({ sessionId: r.descriptor.id, allow: [], spaces: ["acme/dev"] })
    await releaseSecretSession(r.descriptor.id)
  })

  it("refuses `default` for a workspace without an entry, before opening anything", async () => {
    const r = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, workspaceSlug: "elsewhere", secrets: { mode: "blind", spaces: "default" } })
    expect(r).toMatchObject({ ok: false, code: "secrets_spaces_unresolved" })
    expect(provider).not.toHaveBeenCalled()
    expect(started).toHaveLength(0)
  })

  it("refuses spaces when the installed provider is the admin lane", async () => {
    const admin = vi.fn(async () => ({ env: {}, revoke: async () => {} }))
    const r = await spawnAgentSession(
      { ...deps, openSecretSession: admin as unknown as SecretSessionProvider },
      { adapter: "mock", cwd: dir, secrets: { mode: "blind", spaces: ["acme/dev"] } },
    )
    expect(r).toMatchObject({ ok: false, code: "secrets_spaces_unsupported" })
    expect(admin).not.toHaveBeenCalled()
  })

  it("a session without `secrets` gets no proxy, no fake token and no broker call", async () => {
    const r = await spawnAgentSession(deps, { adapter: "mock", cwd: dir })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(provider).not.toHaveBeenCalled()
    const env = (started[0]!.env ?? {}) as Record<string, string>
    expect(env.A_KEY).toBeUndefined()
    expect(env.HTTPS_PROXY).toBeUndefined()
    expect(env.SSL_CERT_FILE).toBeUndefined()
    expect(hasSecretSession(r.descriptor.id)).toBe(false)
  })

  it("keeps a real value out of the refusal and out of the logs when the broker fails", async () => {
    const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")]
    provider.mockRejectedValueOnce(new Error(`broker echoed ${CANARY}`))
    const r = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, secrets: { mode: "blind", spaces: ["acme/dev"] } })
    expect(r.ok).toBe(false)
    expect(JSON.stringify(r)).not.toContain(CANARY)
    for (const s of spies) expect(JSON.stringify(s.mock.calls)).not.toContain(CANARY)
    vi.restoreAllMocks()
  })
})
