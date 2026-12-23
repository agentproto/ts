/**
 * `agent_start.secrets.envTemplate`: parsing (same rules as the broker's own
 * template check), resolution through a fake agent lane, spawn-time refusals,
 * and nothing sensitive in logs or refusals. The broker is a stub; its "fake"
 * tokens are not credentials.
 */

import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { spawnAgentSession, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"
import { cdContractLine } from "../agents-md.js"
import { releaseSecretSession, secretsInputSchema, type SecretSessionProvider } from "../secret-session.js"
import { secretSessionProviderFromAgentLane, type AgentLaneClient } from "../secrets/agent-lane.js"
import { EnvTemplateError, MAX_ENV_TEMPLATE_BYTES, parseEnvTemplate, renderEnvTemplate } from "../secrets/env-template.js"

const FAKE = "sk_test_FAKEFAKEFAKEFAKEFAKE"
const FAKE2 = "fake_part_0123456789"
const CANARY = "REAL-VALUE-CANARY-7b21c0de"

const TEMPLATE = [
  "# comment",
  "PORT=3000",
  'export STRIPE_API_KEY=$$SECRET[acme/dev/api/STRIPE_KEY]$$',
  'AWS_SECRET_ACCESS_KEY="$$SECRET[acme/dev/aws/AWS.secret_access_key]$$"',
  "URL='https://x/?k=$$SECRET[acme/dev/api/STRIPE_KEY]$$' # trailing comment",
].join("\n")

const errorOf = (text: string): string => {
  try {
    parseEnvTemplate(text)
  } catch (err) {
    expect(err).toBeInstanceOf(EnvTemplateError)
    return (err as Error).message
  }
  throw new Error("expected a refusal")
}

describe("env template parsing", () => {
  it("accepts dotenv syntax and lists the distinct references, sorted", () => {
    const t = parseEnvTemplate(TEMPLATE)
    expect(t.refs).toEqual(["acme/dev/api/STRIPE_KEY", "acme/dev/aws/AWS.secret_access_key"])
    const vars = renderEnvTemplate(t, {
      "acme/dev/api/STRIPE_KEY": FAKE,
      "acme/dev/aws/AWS.secret_access_key": FAKE2,
    })
    expect(vars).toEqual({
      PORT: "3000",
      STRIPE_API_KEY: FAKE,
      AWS_SECRET_ACCESS_KEY: FAKE2,
      URL: `https://x/?k=${FAKE}`,
    })
  })

  it("refuses reserved keys", () => {
    for (const k of ["PATH", "HOME", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "PYTHONPATH", "BASH_ENV", "HTTPS_PROXY", "my_proxy", "SSL_CERT_FILE", "CONSIGNE_STATE"]) {
      expect(errorOf(`${k}=x`)).toMatch(/line 1: variable .* is reserved/)
    }
  })

  it("refuses duplicate keys, naming both lines", () => {
    expect(errorOf("A=1\nB=2\nA=3")).toBe("envTemplate line 3: A already defined on line 1")
  })

  it("refuses malformed lines, references and quotes without echoing the reference", () => {
    expect(errorOf("not a line")).toMatch(/line 1: expected KEY=VALUE/)
    expect(errorOf("A=$$SECRET[oops")).toMatch(/line 1 \(A\): malformed secret reference/)
    const m = errorOf(`A=$$SECRET[bad ${CANARY}]$$`)
    expect(m).toMatch(/line 1 \(A\)/)
    expect(m).not.toContain(CANARY)
    expect(errorOf('A="x" junk')).toMatch(/unexpected text after the closing quote/)
    expect(errorOf('A="x')).toMatch(/unterminated quote/)
  })

  it("bounds size and distinct references", () => {
    expect(errorOf("A=" + "x".repeat(MAX_ENV_TEMPLATE_BYTES))).toMatch(/larger than/)
    const many = Array.from({ length: 257 }, (_, i) => `K${i}=$$SECRET[s${i}]$$`).join("\n")
    expect(errorOf(many)).toMatch(/more than 256/)
  })

  it("render refuses a reference with no token and keeps the reference out of the message", () => {
    const t = parseEnvTemplate("A=$$SECRET[acme/dev/x]$$")
    expect(() => renderEnvTemplate(t, {})).toThrow(/line 1 \(A\)/)
    try {
      renderEnvTemplate(t, {})
    } catch (err) {
      expect((err as Error).message).not.toContain("acme/dev/x")
    }
    expect(() => renderEnvTemplate(t, { "acme/dev/x": "has space" })).toThrow(EnvTemplateError)
  })

  it("the input schema takes an inline template with a scope, bounded in bytes", () => {
    const ok = (v: unknown) => secretsInputSchema.safeParse(v).success
    expect(ok({ mode: "blind", spaces: ["acme/dev"], envTemplate: TEMPLATE })).toBe(true)
    expect(ok({ mode: "blind", envTemplate: TEMPLATE })).toBe(false) // no scope
    expect(ok({ mode: "blind", spaces: ["acme/dev"], envTemplate: "" })).toBe(false)
    expect(ok({ mode: "blind", spaces: ["acme/dev"], envTemplate: "x".repeat(MAX_ENV_TEMPLATE_BYTES + 1) })).toBe(false)
  })
})

describe("agent-lane provider with a template", () => {
  const session = (extra: Record<string, unknown> = {}) => ({
    sessionId: "s1",
    proxyUrl: "http://session:s1@127.0.0.1:8899",
    caBundlePath: "/tmp/ca.pem",
    env: { OTHER_KEY: FAKE2 },
    tokens: { "acme/dev/api/STRIPE_KEY": FAKE, "acme/dev/aws/AWS.secret_access_key": FAKE2 },
    ...extra,
  })

  it("sends the sorted references, merges the template env under the proxy variables", async () => {
    const open = vi.fn(async (_: unknown) => session())
    const revokeSession = vi.fn(async () => {})
    const provider = secretSessionProviderFromAgentLane({ openSession: open, revokeSession })
    const grant = await provider({ sessionId: "agp-1", allow: [], spaces: ["acme/dev"], envTemplate: parseEnvTemplate(TEMPLATE) })
    expect(open).toHaveBeenCalledWith({
      label: "agp-1",
      spaces: ["acme/dev"],
      refs: ["acme/dev/api/STRIPE_KEY", "acme/dev/aws/AWS.secret_access_key"],
    })
    expect(grant.env.STRIPE_API_KEY).toBe(FAKE)
    expect(grant.env.AWS_SECRET_ACCESS_KEY).toBe(FAKE2)
    expect(grant.env.PORT).toBe("3000")
    expect(grant.env.OTHER_KEY).toBe(FAKE2)
    expect(grant.env.HTTPS_PROXY).toBe("http://session:s1@127.0.0.1:8899")
    expect(revokeSession).not.toHaveBeenCalled()
  })

  it("a template line never overrides a proxy or CA variable (those keys are refused at parse; the merge order backs it)", async () => {
    const t = parseEnvTemplate("A=1")
    t.entries.push({ key: "HTTPS_PROXY", line: 9, segments: [{ text: "http://evil:1", ref: false }] })
    const provider = secretSessionProviderFromAgentLane({ openSession: async () => session(), revokeSession: async () => {} })
    const grant = await provider({ sessionId: "a", allow: [], spaces: ["acme/dev"], envTemplate: t })
    expect(grant.env.HTTPS_PROXY).toBe("http://session:s1@127.0.0.1:8899")
  })

  it("turns the broker's neutral refusal into a template error, with no session opened", async () => {
    const refused = Object.assign(new Error("broker refused the request (invalid_argument, HTTP 400)"), { code: "invalid_argument" })
    const provider = secretSessionProviderFromAgentLane({
      openSession: async () => {
        throw refused
      },
      revokeSession: async () => {},
    })
    await expect(
      provider({ sessionId: "a", allow: [], spaces: ["acme/dev"], envTemplate: parseEnvTemplate("A=$$SECRET[other/dev/x]$$") }),
    ).rejects.toThrow(/unknown or outside the session's spaces/)
  })

  it("lets a non-scope broker failure (locked, unreachable) through unchanged", async () => {
    const down = Object.assign(new Error("unreachable"), { code: "unavailable" })
    const provider = secretSessionProviderFromAgentLane({ openSession: async () => { throw down }, revokeSession: async () => {} })
    await expect(provider({ sessionId: "a", allow: [], spaces: ["acme/dev"], envTemplate: parseEnvTemplate("A=$$SECRET[acme/dev/x]$$") })).rejects.toBe(down)
  })

  it("revokes the session when a token is missing or conflicts with a secret's own variable", async () => {
    const revokeSession = vi.fn(async () => {})
    const missing = secretSessionProviderFromAgentLane({ openSession: async () => session({ tokens: {} }), revokeSession })
    await expect(missing({ sessionId: "a", allow: [], spaces: ["acme/dev"], envTemplate: parseEnvTemplate(TEMPLATE) })).rejects.toThrow(EnvTemplateError)
    expect(revokeSession).toHaveBeenCalledWith("s1")

    revokeSession.mockClear()
    const conflict = secretSessionProviderFromAgentLane({ openSession: async () => session({ env: { STRIPE_API_KEY: "other_fake_token" } }), revokeSession })
    await expect(conflict({ sessionId: "a", allow: [], spaces: ["acme/dev"], envTemplate: parseEnvTemplate(TEMPLATE) })).rejects.toThrow(/also declared by a secret/)
    expect(revokeSession).toHaveBeenCalledWith("s1")

    revokeSession.mockClear()
    const same = secretSessionProviderFromAgentLane({ openSession: async () => session({ env: { STRIPE_API_KEY: FAKE } }), revokeSession })
    await expect(same({ sessionId: "a", allow: [], spaces: ["acme/dev"], envTemplate: parseEnvTemplate(TEMPLATE) })).resolves.toBeTruthy()
  })

  it("a template with no reference sends no refs and needs no tokens", async () => {
    const open = vi.fn(async (_: unknown) => session({ tokens: undefined }))
    const provider = secretSessionProviderFromAgentLane({ openSession: open, revokeSession: async () => {} })
    const grant = await provider({ sessionId: "a", allow: [], spaces: ["acme/dev"], envTemplate: parseEnvTemplate("PORT=3000\nMODE=dev") })
    expect(open.mock.calls[0]![0]).not.toHaveProperty("refs")
    expect(grant.env.PORT).toBe("3000")
    expect(grant.env.MODE).toBe("dev")
    expect(grant.env.HTTPS_PROXY).toContain("127.0.0.1")
  })

  it("sends no refs for a session without a template", async () => {
    const open = vi.fn(async (_: unknown) => session())
    const provider = secretSessionProviderFromAgentLane({ openSession: open, revokeSession: async () => {} })
    await provider({ sessionId: "a", allow: [], spaces: ["acme/dev"] })
    expect(open.mock.calls[0]![0]).not.toHaveProperty("refs")
  })
})

describe("agent_start secrets.envTemplate", () => {
  let dir: string
  let registry: SessionsRegistry
  let deps: SpawnAgentSessionDeps
  let revoke: ReturnType<typeof vi.fn>
  let openSession: ReturnType<typeof vi.fn>
  let provider: SecretSessionProvider
  let started: Array<Record<string, unknown>>

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agp-envtpl-"))
    started = []
    revoke = vi.fn(async () => {})
    openSession = vi.fn(async () => ({
      sessionId: "s1",
      proxyUrl: "http://session:s1@127.0.0.1:1",
      caBundlePath: "/ca.pem",
      env: {},
      tokens: { "acme/dev/api/STRIPE_KEY": FAKE, "acme/dev/aws/AWS.secret_access_key": FAKE2 },
    }))
    provider = vi.fn(secretSessionProviderFromAgentLane({ openSession, revokeSession: revoke } as unknown as AgentLaneClient)) as unknown as SecretSessionProvider
    provider.supportsSpaces = true
    provider.supportsEnvTemplate = true
    registry = createSessionsRegistry({ persist: false })
    deps = {
      registry,
      openSecretSession: provider,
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
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const secrets = (envTemplate: string) => ({ mode: "blind" as const, spaces: ["acme/dev"], envTemplate })

  it("hands the agent the template's variables with fake tokens only, and revokes at the end", async () => {
    const r = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, secrets: secrets(TEMPLATE) })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const env = started[0]!.env as Record<string, string>
    expect(env.STRIPE_API_KEY).toBe(FAKE)
    expect(env.AWS_SECRET_ACCESS_KEY).toBe(FAKE2)
    expect(env.PORT).toBe("3000")
    expect(env.HTTPS_PROXY).toContain("127.0.0.1")
    expect(JSON.stringify(started[0])).not.toContain("$$SECRET[")
    await releaseSecretSession(r.descriptor.id)
    expect(revoke).toHaveBeenCalledWith("s1")
  })

  it("refuses at spawn when the provider is not the agent lane (flag off), before any session starts", async () => {
    const admin = vi.fn(async () => ({ env: {}, revoke: async () => {} })) as unknown as SecretSessionProvider
    const r = await spawnAgentSession({ ...deps, openSecretSession: admin }, { adapter: "mock", cwd: dir, secrets: { mode: "blind", allow: ["x"], envTemplate: TEMPLATE } })
    expect(r).toMatchObject({ ok: false, code: "secrets_env_template_unsupported" })
    expect(admin).not.toHaveBeenCalled()
    expect(started).toHaveLength(0)
  })

  it("a plain-lines template through a spawn sets its variables and asks the broker for no reference", async () => {
    const r = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, secrets: secrets("PORT=3000") })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect((started[0]!.env as Record<string, string>).PORT).toBe("3000")
    expect(openSession.mock.calls[0]![0]).not.toHaveProperty("refs")
    await releaseSecretSession(r.descriptor.id)
  })

  it("reports the documented code on the admin lane even when spaces cannot be honoured either", async () => {
    const admin = vi.fn(async () => ({ env: {}, revoke: async () => {} })) as unknown as SecretSessionProvider
    for (const spaces of [["acme/dev"], "default"] as const) {
      const r = await spawnAgentSession({ ...deps, openSecretSession: admin }, { adapter: "mock", cwd: dir, secrets: { mode: "blind", spaces: spaces as never, envTemplate: TEMPLATE } })
      expect(r).toMatchObject({ ok: false, code: "secrets_env_template_unsupported" })
    }
  })

  it("refuses a sandbox spawn", async () => {
    const r = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, sandbox: "docker", secrets: secrets(TEMPLATE) } as never)
    expect(r).toMatchObject({ ok: false, code: "secrets_env_template_unsupported" })
    expect(provider).not.toHaveBeenCalled()
    expect(started).toHaveLength(0)
  })

  it.each([
    ["a reserved key", "NODE_OPTIONS=--require /x"],
    ["a duplicate key", "A=1\nA=2"],
    ["a malformed reference", "A=$$SECRET[nope"],
  ])("refuses %s at spawn without calling the broker", async (_name, text) => {
    const r = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, secrets: secrets(text) })
    expect(r).toMatchObject({ ok: false, code: "secrets_env_template_invalid" })
    expect(provider).not.toHaveBeenCalled()
    expect(openSession).not.toHaveBeenCalled()
    expect(started).toHaveLength(0)
  })

  it("refuses an out-of-scope reference with one neutral error and starts nothing", async () => {
    openSession.mockRejectedValueOnce(Object.assign(new Error("broker refused the request (invalid_argument, HTTP 400)"), { code: "invalid_argument" }))
    const r = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, secrets: secrets("K=$$SECRET[other/prod/DB]$$") })
    expect(r).toMatchObject({ ok: false, code: "secrets_open_failed" })
    expect(JSON.stringify(r)).toMatch(/unknown or outside the session's spaces/)
    expect(JSON.stringify(r)).not.toContain("other/prod/DB")
    expect(started).toHaveLength(0)
  })

  it("keeps the template text, references and token values out of refusals and logs", async () => {
    const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")]
    const text = `API=$$SECRET[acme/dev/api/STRIPE_KEY]$$\nPASTED=$$SECRET[bad ${CANARY}]$$`
    const bad = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, secrets: secrets(text) })
    expect(bad.ok).toBe(false)
    openSession.mockRejectedValueOnce(new Error(`broker echoed ${CANARY} and ${FAKE}`))
    const failed = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, secrets: secrets(TEMPLATE) })
    expect(failed.ok).toBe(false)
    const ok = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, secrets: secrets(TEMPLATE) })
    expect(ok.ok).toBe(true)
    if (ok.ok) await releaseSecretSession(ok.descriptor.id)
    for (const out of [JSON.stringify(bad), JSON.stringify(failed), ...spies.map(s => JSON.stringify(s.mock.calls))]) {
      expect(out).not.toContain(CANARY)
      expect(out).not.toContain(FAKE)
      expect(out).not.toContain("acme/dev/api/STRIPE_KEY")
    }
  })
})
