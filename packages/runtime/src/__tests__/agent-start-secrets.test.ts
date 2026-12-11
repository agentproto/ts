/**
 * `agent_start({ secrets })`: a local spawn gets the broker's fake tokens plus
 * the proxy/CA variables in its env, the broker grant is held for the session,
 * and a spawn that fails (or is refused) releases it. The broker is a stub;
 * the "fake" values here are not credentials.
 */

import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { spawnAgentSession, type SpawnAgentSessionDeps } from "../session-spawn.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions.js"
import { cdContractLine } from "../agents-md.js"
import { buildBlindEnv, hasSecretSession, releaseSecretSession, type SecretSessionProvider } from "../secret-session.js"

const FAKE = "sk_test_FAKEFAKEFAKEFAKEFAKE"

describe("agent_start secrets", () => {
  let dir: string
  let registry: SessionsRegistry
  let deps: SpawnAgentSessionDeps
  let revoke: ReturnType<typeof vi.fn>
  let provider: ReturnType<typeof vi.fn>
  let started: Array<Record<string, unknown>>
  let startFails = false

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agp-secrets-spawn-"))
    started = []
    startFails = false
    revoke = vi.fn(async () => {})
    provider = vi.fn(async () => ({
      env: buildBlindEnv({ proxyUrl: "http://session:s1@127.0.0.1:8899", caBundlePath: "/state/ca.pem", env: { STRIPE_API_KEY: FAKE } }),
      revoke: revoke as unknown as () => Promise<void>,
    }))
    registry = createSessionsRegistry({ persist: false })
    deps = {
      registry,
      openSecretSession: provider as unknown as SecretSessionProvider,
      resolveAgentAdapter: async () => ({
        commandPreview: "mock",
        startSession: (async (opts: Record<string, unknown>): Promise<AgentSessionLike> => {
          started.push(opts)
          if (startFails) throw new Error("adapter refused to start")
          return {
            sessionId: "x",
            // eslint-disable-next-line require-yield
            async *send() {
              return
            },
            async cancel() {},
            async close() {},
          }
        }) as unknown as (opts: unknown) => Promise<AgentSessionLike>,
      }),
      resolveAgentsMd: async () => ({ mode: "absent", contractLine: cdContractLine }),
      resolveWorkspaceRules: async () => ({}),
    }
  })
  afterEach(async () => {
    registry.shutdown()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  it("hands the agent fakes and proxy variables, and holds the grant", async () => {
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: dir,
      secrets: { mode: "blind", allow: ["stripe-test"] },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(provider).toHaveBeenCalledWith({ sessionId: result.descriptor.id, allow: ["stripe-test"] })
    const env = started[0]!.env as Record<string, string>
    expect(env.STRIPE_API_KEY).toBe(FAKE)
    expect(env.HTTPS_PROXY).toContain("127.0.0.1:8899")
    expect(env.NODE_EXTRA_CA_CERTS).toBe("/state/ca.pem")
    expect(hasSecretSession(result.descriptor.id)).toBe(true)
    await releaseSecretSession(result.descriptor.id)
    expect(revoke).toHaveBeenCalledTimes(1)
  })

  it("releases the grant when the adapter fails to start", async () => {
    startFails = true
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, secrets: { mode: "blind", allow: ["a"] } })
    expect(result.ok).toBe(false)
    expect(provider).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledTimes(1))
  })

  it("does not leak a provider failure's text into the refusal", async () => {
    provider.mockRejectedValueOnce(new Error(`vault says ${FAKE}`))
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, secrets: { mode: "blind", allow: ["a"] } })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("secrets_open_failed")
    expect(result.message).not.toContain(FAKE)
    expect(started).toHaveLength(0)
  })

  it("refuses without a broker and for non-local targets", async () => {
    const none = await spawnAgentSession(
      { ...deps, openSecretSession: undefined },
      { adapter: "mock", cwd: dir, secrets: { mode: "blind", allow: [] } },
    )
    expect(none).toMatchObject({ ok: false, code: "secrets_not_enabled" })
    const box = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: dir,
      sandbox: "local",
      secrets: { mode: "blind", allow: [] },
    })
    expect(box).toMatchObject({ ok: false, code: "secrets_unsupported_target" })
    expect(provider).not.toHaveBeenCalled()
  })
})

describe("agent_start secrets over HTTP and on provider failure", () => {
  it("maps the field on the HTTP twin and refuses a malformed one", async () => {
    const { buildSpawnSessionHttpArgs, invalidSpawnHttpField } = await import("../http-spawn-args.js")
    expect(invalidSpawnHttpField({ secrets: { mode: "blind", allow: ["a"] } })).toBeUndefined()
    expect(invalidSpawnHttpField({ secrets: { mode: "reveal", allow: ["a"] } })?.error).toBe("secrets_invalid")
    const args = buildSpawnSessionHttpArgs({ secrets: { mode: "blind", allow: ["a"] } } as never)
    expect(args.secrets).toEqual({ mode: "blind", allow: ["a"] })
  })
})
