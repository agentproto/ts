/**
 * A child started with nothing said takes its parent's model and access. The
 * assertions read what the driver's `startSession` receives (model and billing
 * credential), not only the descriptor. Credentials are fakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { registerSubaccountProvider, unregisterSubaccountProvider, type AuthProfile } from "@agentproto/auth"

import { spawnAgentSession, type SpawnAgentSessionDeps, type SpawnAgentSessionInput } from "../spawn/session-spawn.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { addHarnessPreset } from "../harness-preset-store.js"
import { cdContractLine } from "../agents-md.js"
import type { AdapterAuthDescriptor } from "../config/spawn-defaults.js"

const profiles = vi.hoisted(() => ({ byId: {} as Record<string, import("@agentproto/auth").AuthProfile> }))
vi.mock("@agentproto/auth", async importOriginal => {
  const actual = await importOriginal<typeof import("@agentproto/auth")>()
  return {
    ...actual,
    getAuthProfile: vi.fn(async (id: string) => profiles.byId[id]),
    listAuthProfiles: vi.fn(async () => Object.values(profiles.byId)),
  }
})

const DESCRIPTOR: AdapterAuthDescriptor = {
  provider: "anthropic",
  authSubscription: { setEnv: "ANTHROPIC_AUTH_TOKEN" },
  gatewayAuth: { setEnv: "ANTHROPIC_AUTH_TOKEN" },
}
const MODEL = "anthropic/claude-sonnet-4-5"
const PARENT_KEY = "key-of-the-parent-profile-0001"

const fakeSession = () => ({ sessionId: "acp_test", async *send() {}, async cancel() {}, async close() {} })

describe("spawnAgentSession parent model/access inheritance", () => {
  let registry: SessionsRegistry
  let starts: Array<Record<string, unknown>>
  let deps: SpawnAgentSessionDeps

  beforeEach(() => {
    const profile: AuthProfile = { id: "parent-profile", endpoint: "anthropic", method: "api-key", subaccount: { kind: "org", id: "o" } }
    profiles.byId = { "parent-profile": profile }
    registerSubaccountProvider({
      id: "fake-vendor",
      endpoints: ["anthropic", "openrouter"],
      kinds: ["org"],
      list: async () => ({ account: { id: "acct" }, subaccounts: [] }),
      resolve: async (p: AuthProfile) => ({ credential: p.id === "parent-profile" ? PARENT_KEY : "key-of-another-profile-0002" }),
    })
    registry = createSessionsRegistry({ persist: false })
    starts = []
    deps = {
      registry,
      resolveAgentAdapter: async () => ({
        commandPreview: "mock-adapter",
        authDescriptor: DESCRIPTOR,
        async startSession(args: unknown) {
          starts.push(args as Record<string, unknown>)
          return fakeSession() as never
        },
      }),
      resolveAgentsMd: async () => ({ mode: "absent", contractLine: cdContractLine }),
      resolveWorkspaceRules: async () => ({}),
      loadDefaultsConfig: async () => undefined,
      loadRoleRegistry: async () => ({}),
    }
  })

  afterEach(() => {
    unregisterSubaccountProvider("fake-vendor")
    registry.shutdown()
  })

  const parentRow = (extra: Record<string, unknown> = {}) =>
    registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeSession() as never,
      adapterSlug: "fake-cli",
      harness: "fake-cli",
      model: MODEL,
      accessProfile: { profileRef: "parent-profile", endpoint: "anthropic", method: "api-key" },
      ...extra,
    })

  /** A child of `parentId`, proved by its session token unless `overDeps` says otherwise. */
  const spawnChild = async (
    parentId: string,
    input: Partial<SpawnAgentSessionInput> = {},
    overDeps: Partial<SpawnAgentSessionDeps> = { callerCredentialSessionId: parentId },
  ) => {
    const result = await spawnAgentSession(
      { ...deps, ...overDeps },
      { adapter: "fake-cli", cwd: "/tmp", autoParentSessionId: parentId, callerSessionId: parentId, ...input },
    )
    if (!result.ok) throw new Error(`${result.code}: ${result.message}`)
    return result.descriptor
  }

  const expectNothingInherited = () => {
    expect(starts).toHaveLength(1)
    expect(JSON.stringify(starts[0])).not.toContain(PARENT_KEY)
    expect(starts[0]?.model).toBeUndefined()
  }

  it("hands the driver the parent's model and the key of the parent's profile", async () => {
    const descriptor = await spawnChild(parentRow().id)
    expect(starts[0]?.auth).toMatchObject({ mode: "api-key", credential: PARENT_KEY })
    expect(starts[0]?.model).toContain("claude-sonnet-4-5")
    expect(descriptor.model).toBe(MODEL)
    expect(descriptor.accessProfile?.profileRef).toBe("parent-profile")
  })

  it("inherits for a child of the orchestrator scope's owner", async () => {
    const id = parentRow().id
    await spawnChild(id, {}, { callerScope: { ownerSessionId: id, depth: 0, maxDepth: 3, maxChildren: 5 } as never })
    expect(starts[0]?.auth).toMatchObject({ credential: PARENT_KEY })
  })

  it("keeps the profile's model list applying to the inherited model", async () => {
    profiles.byId["parent-profile"] = { ...profiles.byId["parent-profile"]!, models: { ids: ["claude-haiku-4-5"] } } as AuthProfile
    const parent = parentRow()
    await expect(spawnChild(parent.id)).rejects.toThrow(/access_profile_ineligible/)
    expect(starts).toHaveLength(0)
  })

  it("holds the inherited model to the child's model policy", async () => {
    const parent = parentRow()
    await expect(spawnChild(parent.id, { modelPolicy: { allow: ["zero-cost"] } })).rejects.toThrow(
      /model_policy_refused.*claude-sonnet-4-5.*not in any allowed list/,
    )
    expect(starts).toHaveLength(0)
  })

  it("derives the route an inherited model spells", async () => {
    profiles.byId["parent-profile"] = { ...profiles.byId["parent-profile"]!, endpoint: "openrouter" }
    const descriptor = await spawnChild(parentRow({ model: `${MODEL}@openrouter` }).id)
    expect(starts[0]?.auth).toMatchObject({ credential: PARENT_KEY })
    expect(descriptor.route?.gateway).toBe("openrouter")
  })

  const echo = (mode: "api-key" | "subscription", credentialSource: string) => ({ mode, credentialSource, fingerprint: "f" })

  it.each([
    ["a direct api key", { auth: echo("api-key", "explicit-config") }],
    ["a stored api key", { auth: echo("api-key", "providers-store") }],
    ["a given subscription token", { auth: echo("subscription", "explicit-config") }],
    ["a route", { route: { gateway: "openrouter" } }],
    ["a model that spells its route", { model: `${MODEL}@openrouter` }],
  ])("passes nothing on from a parent without a profile paying through %s", async (_label, extra) => {
    await spawnChild(parentRow({ accessProfile: undefined, ...extra }).id)
    expectNothingInherited()
  })

  it("passes the model on from a parent on the harness's own login", async () => {
    await spawnChild(parentRow({ accessProfile: undefined, auth: echo("subscription", "cli-local-login") }).id)
    expect(starts[0]?.model).toContain("claude-sonnet-4-5")
  })

  it("says in the response what was inherited and from which session", async () => {
    const parent = parentRow()
    const result = await spawnAgentSession(
      { ...deps, callerCredentialSessionId: parent.id },
      { adapter: "fake-cli", cwd: "/tmp" },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const warning = result.warnings?.find(line => line.includes("inherited"))
    expect(warning).toContain(parent.id)
    expect(warning).toContain(MODEL)
    expect(warning).toContain("parent-profile")
  })

  it("ignores a parent id the daemon did not prove", async () => {
    await spawnChild(parentRow().id, {}, {})
    expectNothingInherited()
  })

  it("ignores a declared parent, whoever the token proves", async () => {
    const other = registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: fakeSession() as never, adapterSlug: "fake-cli" })
    await spawnChild(parentRow().id, { parentSessionId: parentRow().id }, { callerCredentialSessionId: other.id })
    expectNothingInherited()
  })

  it("inherits the model only when the parent has no access profile", async () => {
    const descriptor = await spawnChild(parentRow({ accessProfile: undefined }).id)
    expect(starts[0]?.model).toContain("claude-sonnet-4-5")
    expect(descriptor.accessProfile).toBeUndefined()
  })

  it("does not add the parent's access to a model the caller named", async () => {
    const descriptor = await spawnChild(parentRow().id, { model: "anthropic/claude-haiku-4-5" })
    expect(descriptor.model).toBe("anthropic/claude-haiku-4-5")
    expect(descriptor.accessProfile).toBeUndefined()
    expect(JSON.stringify(starts[0])).not.toContain(PARENT_KEY)
  })

  it("keeps the access the caller named, without adding the parent's model", async () => {
    profiles.byId["caller-profile"] = { ...profiles.byId["parent-profile"]!, id: "caller-profile" }
    const descriptor = await spawnChild(parentRow().id, { access: { profileRef: "caller-profile" } })
    expect(descriptor.accessProfile?.profileRef).toBe("caller-profile")
    expect(starts[0]?.auth).toMatchObject({ credential: "key-of-another-profile-0002" })
    expect(starts[0]?.model).toBeUndefined()
  })

  it.each([
    ["a direct key", { auth: { mode: "api-key" as const, apiKey: "caller-key-000000000001" } }],
    ["a route", { route: { gateway: "openrouter" } }],
    ["a base_url option", { options: { base_url: "https://example.test" } }],
  ])("does not inherit when the caller gives %s", async (_label, input) => {
    await spawnChild(parentRow().id, input)
    expectNothingInherited()
  })

  it.each([
    ["an auth block", { auth: { mode: "api-key" as const, apiKey: "config-key-000000000001" } }],
    ["a base_url option", { options: { base_url: "https://example.test" } }],
  ])("does not inherit when daemon config gives the harness %s", async (_label, block) => {
    const id = parentRow().id
    await spawnChild(id, {}, { callerCredentialSessionId: id, loadDefaultsConfig: async () => ({ harnesses: { "fake-cli": block } }) })
    expectNothingInherited()
  })

  it("does not inherit over a favorite that names a model", async () => {
    await spawnChild(parentRow().id, { preset: { id: "fav", name: "Fav", harness: "fake-cli", model: "anthropic/claude-haiku-4-5" } as never })
    expect(JSON.stringify(starts[0])).not.toContain(PARENT_KEY)
    expect(starts[0]?.model).toContain("claude-haiku-4-5")
  })

  it("does not inherit over a harness default preset that bills on the harness's own login", async () => {
    await addHarnessPreset({ id: "own", harnessSlug: "fake-cli", name: "Own login", isDefault: true })
    await spawnChild(parentRow().id)
    expectNothingInherited()
  })

  it("does not inherit over an agent manifest that names a model", async () => {
    const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const cwd = await mkdtemp(join(tmpdir(), "agp-inherit-agent-"))
    await mkdir(join(cwd, ".agents", "dev"), { recursive: true })
    await writeFile(
      join(cwd, ".agents", "dev", "AGENT.md"),
      "---\nschema: agent/v1\nid: dev\ndescription: Dev agent\nversion: 1.0.0\nmodel: anthropic/claude-haiku-4-5\n---\nWork.\n",
    )
    try {
      await spawnChild(parentRow().id, { cwd, agentId: "dev" })
      expect(JSON.stringify(starts[0])).not.toContain(PARENT_KEY)
      expect(starts[0]?.model).toContain("claude-haiku-4-5")
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it("does not inherit across harnesses", async () => {
    await spawnChild(parentRow({ adapterSlug: "other-cli", harness: "other-cli" }).id)
    expectNothingInherited()
  })

  it.each([
    ["in a sandbox", { sandboxId: "sbx_1", sandboxProvider: "e2b" }],
    ["remote", { remote: true }],
    ["a cloud session", { meta: { cloud: JSON.stringify({ vendor: "anthropic" }) } }],
  ])("does not inherit from a parent that is %s", async (_label, extra) => {
    await spawnChild(parentRow(extra).id)
    expectNothingInherited()
  })

  it("does not inherit into a cloud child", async () => {
    const parent = parentRow({ adapterSlug: "claude-code", harness: "claude-code" })
    const descriptor = await spawnChild(parent.id, { adapter: "claude-code", harness: "claude-code", cloud: "anthropic" })
    expect(descriptor.model).not.toBe(MODEL)
    expect(descriptor.accessProfile).toBeUndefined()
    expectNothingInherited()
  })
})
