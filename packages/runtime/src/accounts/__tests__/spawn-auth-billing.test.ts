/**
 * What a spawn asks for in `auth` / `access` is applied, refused, or answered
 * with a warning naming the right field. It is never replaced silently by
 * another billing account (the harness default preset, usually).
 */

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AuthProfile } from "@agentproto/auth"
import { z } from "zod"

const state = vi.hoisted(() => ({
  preset: undefined as Record<string, unknown> | undefined,
  profiles: {} as Record<string, AuthProfile>,
}))
vi.mock("../../harness-preset-store.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../../harness-preset-store.js")>()),
  getDefaultHarnessPreset: vi.fn(async () => state.preset),
}))
vi.mock("@agentproto/auth", async importOriginal => ({
  ...(await importOriginal<typeof import("@agentproto/auth")>()),
  getAuthProfile: vi.fn(async (id: string) => state.profiles[id]),
  KeychainStore: vi.fn().mockImplementation(() => ({
    read: vi.fn(async ({ path }: { path: string }) => ({ value: `key-of-${path}`, kind: "pat" as const })),
  })),
}))

import { buildSpawnSessionHttpArgs, invalidSpawnHttpField } from "../../http/http-spawn-args.js"
import { createSessionsRegistry, type AgentSessionLike } from "../../sessions/sessions.js"
import { agentStartInputShape } from "../../spawn/agent-start-schema.js"
import {
  spawnAgentSession,
  type SpawnAgentSessionDeps,
  type SpawnAgentSessionInput,
} from "../../spawn/session-spawn.js"

const SECRET = "sk-explicit-secret-value"

function profile(id: string): AuthProfile {
  return { id, endpoint: "openrouter", method: "api-key", credentialRef: id }
}

function setup(profileGate?: "observe" | "enforce") {
  const startSession = vi.fn(async (_args: { auth?: { credential?: string } }): Promise<AgentSessionLike> => ({
    sessionId: "acp_test",
    async *send() {},
    async cancel() {},
    async close() {},
  }))
  const registry = createSessionsRegistry({ persist: false })
  const deps: SpawnAgentSessionDeps = {
    registry,
    resolveAgentAdapter: async () => ({
      startSession: startSession as never,
      commandPreview: "mock-adapter",
      authDescriptor: { provider: "openrouter" },
    }),
    ...(profileGate ? { loadDefaultsConfig: async () => ({ spawn: { profileGate } }) } : {}),
  }
  const spawn = (input: Record<string, unknown>) =>
    spawnAgentSession(deps, { adapter: "hermes", cwd: "/tmp", ...input } as SpawnAgentSessionInput)
  return { spawn, startSession, registry }
}

type Result = Awaited<ReturnType<typeof spawnAgentSession>>

function refused(result: Result) {
  if (result.ok) throw new Error("expected a refusal")
  return result
}
function started(result: Result) {
  if (!result.ok) throw new Error(`expected a spawn, got ${result.code}: ${result.message}`)
  return result
}

beforeEach(() => {
  state.preset = { id: "fallback", harnessSlug: "hermes", name: "Fallback", profileRef: "default-acct", isDefault: true }
  state.profiles = { "default-acct": profile("default-acct"), "team-acct": profile("team-acct") }
})

describe("auth against the harness default preset", () => {
  it("bills a complete explicit credential, not the default preset's profile", async () => {
    const { spawn, startSession } = setup()
    const result = started(await spawn({ auth: { mode: "api-key", apiKey: SECRET } }))
    expect(startSession.mock.calls[0]?.[0].auth?.credential).toBe(SECRET)
    expect(result.descriptor.accessProfile).toBeUndefined()
    expect(JSON.stringify([result.warnings, result.descriptor])).not.toContain(SECRET)
  })

  it.each([
    ["a profile id put in auth.source", { source: "team-acct" }, "auth.source"],
    ["a credential without its mode", { apiKey: SECRET }, "auth.apiKey"],
    ["a credential next to a host source", { mode: "api-key", apiKey: SECRET, source: "claude-code-oauth" }, "auth.source"],
    ["a credential for the other mode", { mode: "subscription", apiKey: SECRET }, "auth.apiKey"],
    ["a mode the default profile does not have", { mode: "subscription" }, "auth.mode"],
  ])("refuses %s", async (_name, auth, field) => {
    const { spawn, startSession } = setup()
    const result = refused(await spawn({ auth }))
    expect(result.code).toBe("access_profile_conflict")
    expect(result.message).toContain(field)
    expect(result.message).toContain("access.profileRef")
    expect(result.message).toContain("default-acct")
    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(startSession).not.toHaveBeenCalled()
  })

  it("accepts a mode that matches the default profile", async () => {
    const { spawn } = setup()
    const result = started(await spawn({ auth: { mode: "api-key" } }))
    expect(result.descriptor.accessProfile?.profileRef).toBe("default-acct")
  })

  it("does not claim the default preset pays when access.profileRefs names the account", async () => {
    const { spawn } = setup()
    const result = started(await spawn({ access: { profileRefs: ["team-acct"] } }))
    expect(result.descriptor.accessProfile?.profileRef).toBe("team-acct")
    expect((result.warnings ?? []).join(" ")).not.toContain("default preset")
  })
})

describe("auth against session presets", () => {
  const preset = (over: Record<string, unknown>) => ({
    id: "p", name: "P", harness: "hermes", access: { profileRef: "team-acct" }, ...over,
  })

  it("bills a complete explicit credential over a defaultFor preset's profile", async () => {
    const { spawn, startSession } = setup()
    const result = started(
      await spawn({ auth: { mode: "api-key", apiKey: SECRET }, sessionPresets: [preset({ defaultFor: "hermes" })] }),
    )
    expect(startSession.mock.calls[0]?.[0].auth?.credential).toBe(SECRET)
    expect(result.descriptor.accessProfile).toBeUndefined()
  })

  it("refuses an explicit credential next to a named preset that pins a profile", async () => {
    const { spawn, startSession } = setup()
    const result = refused(await spawn({ auth: { mode: "api-key", apiKey: SECRET }, preset: preset({}) }))
    expect(result.code).toBe("access_profile_conflict")
    expect(result.message).toContain("drop the preset")
    expect(startSession).not.toHaveBeenCalled()
  })
})

describe("auth against access", () => {
  it.each([
    [{ mode: "api-key", apiKey: SECRET }, "auth.apiKey"],
    [{ mode: "subscription", token: SECRET }, "auth.token"],
    [{ source: "claude-code-oauth" }, "auth.source"],
    [{ mode: "subscription" }, "auth.mode"],
  ])("refuses %j next to access.profileRef", async (auth, field) => {
    const { spawn, startSession } = setup()
    const result = refused(await spawn({ auth, access: { profileRef: "team-acct" } }))
    expect(result.code).toBe("access_profile_conflict")
    expect(result.message).toContain(field)
    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(startSession).not.toHaveBeenCalled()
  })

  it("warns about credential settings a profile makes useless", async () => {
    const { spawn } = setup()
    const result = started(await spawn({ auth: { provider: "anthropic" }, access: { profileRef: "team-acct" } }))
    expect((result.warnings ?? []).join(" ")).toMatch(/`auth\.provider`.*"team-acct"/)
  })

  it("refuses an unknown profile named through auth", async () => {
    const { spawn, startSession } = setup()
    const result = refused(await spawn({ auth: { profileRef: "nope" } }))
    expect(result.code).toBe("access_profile_not_found")
    expect(startSession).not.toHaveBeenCalled()
  })

  it("names the field to use when the auth profile alias is malformed", async () => {
    const { spawn } = setup()
    const result = started(await spawn({ auth: { profileRef: { id: "team-acct" } } }))
    expect(result.warnings?.[0]).toMatch(/`auth\.profileRef` was ignored.*`access\.profileRef`/)
  })

  it("refuses an access block that names no profile it understands", async () => {
    const parsed = z.object(agentStartInputShape).parse({ access: { profile: "team-acct" } })
    const { spawn, startSession } = setup()
    const result = refused(await spawn({ access: parsed.access }))
    expect(result.message).toMatch(/`access\.profile`.*`access\.profileRef`/)
    expect(startSession).not.toHaveBeenCalled()
  })

  it("warns about an unknown access key next to a valid profile", async () => {
    const { spawn } = setup()
    const result = started(await spawn({ access: { profileRef: "team-acct", extra: 1 } }))
    expect(result.descriptor.accessProfile?.profileRef).toBe("team-acct")
    expect((result.warnings ?? []).join(" ")).toContain("`access.extra`")
  })
})

describe("a child session whose parent bills another profile", () => {
  async function withParent(gate: "observe" | "enforce") {
    const ctx = setup(gate)
    const parent = started(await ctx.spawn({ access: { profileRef: "default-acct" } })).descriptor
    ctx.startSession.mockClear()
    return { ...ctx, child: { parentSessionId: parent.id, callerSessionId: parent.id } }
  }

  it("bills the profile the child names in auth, not the parent's", async () => {
    const { spawn, child } = await withParent("observe")
    const result = started(await spawn({ ...child, auth: { profileRef: "team-acct" } }))
    expect(result.descriptor.parentSessionId).toBe(child.parentSessionId)
    expect(result.descriptor.accessProfile?.profileRef).toBe("team-acct")
    expect((result.warnings ?? []).join(" ")).toContain("access.profileRef")
  })

  it("still refuses, under the enforced gate, a profile the parent may not pass on", async () => {
    const { spawn, child, startSession } = await withParent("enforce")
    const result = refused(await spawn({ ...child, auth: { profileRef: "team-acct" } }))
    expect(result.code).toBe("auth_profile_denied")
    expect(startSession).not.toHaveBeenCalled()
  })
})

describe("POST /sessions/agent", () => {
  it.each(["auth", "access"])("answers 400 when `%s` is not an object, without echoing it", field => {
    const invalid = invalidSpawnHttpField({ [field]: SECRET })
    expect(invalid?.message).toContain("access.profileRef")
    expect(JSON.stringify(invalid)).not.toContain(SECRET)
    expect(invalidSpawnHttpField({ [field]: JSON.stringify({}) })).toBeUndefined()
    expect(invalidSpawnHttpField({ [field]: null })).toBeUndefined()
  })

  it.each([
    [{ access: { profile: "team-acct" } }, false, "access.profile"],
    [{ auth: { profileRef: { id: "team-acct" } } }, true, "`auth.profileRef` was ignored"],
  ])("hands %j to the spawn core instead of dropping it", async (body, ok, notice) => {
    const { spawn } = setup()
    const { adapter: _adapter, ...args } = buildSpawnSessionHttpArgs(body, "hermes")
    const result = await spawn({ ...args })
    expect(result.ok).toBe(ok)
    expect(JSON.stringify(result.ok ? result.warnings : result.message)).toContain(notice)
  })
})
