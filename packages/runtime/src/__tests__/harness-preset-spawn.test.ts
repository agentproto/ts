/**
 * Spawn-path integration for harness default presets (harness-presets.json).
 *
 * When a spawn pins NEITHER an explicit `access.profileRef` NOR one via a user
 * preset, `spawnAgentSession` falls back to the harness's default preset — its
 * `profileRef` + `defaultModel` replace the legacy "first eligible profile"
 * ambient resolution. These tests mock the preset store (so no real
 * `~/.agentproto/harness-presets.json` is read) and the auth profile/keychain
 * reads (same seam the sibling `session-spawn.test.ts` mocks), then assert the
 * preset's model reaches the wire and its profile lands on the descriptor.
 */

import { describe, it, expect, vi, beforeEach } from "vitest"
import type { AuthProfile } from "@agentproto/auth"
import type { CatalogProvider } from "@agentproto/model-catalog"

// The harness default preset the spawn path should fall back to. A test that
// wants "no default" sets this to undefined.
const presetState = vi.hoisted(() => ({
  value: undefined as
    | { id: string; harnessSlug: string; name: string; profileRef?: string; defaultModel?: string; isDefault: boolean }
    | undefined,
}))
vi.mock("../harness-preset-store.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../harness-preset-store.js")>()
  return {
    ...actual,
    getDefaultHarnessPreset: vi.fn(async (_slug: string) => presetState.value),
  }
})

// Deterministic named-profile + keychain reads — the `access.profileRef`
// resolution branch. `eligibleProfiles` stays real (pure endpoint/method).
const authProfileState = vi.hoisted(() => ({
  profiles: {} as Record<string, AuthProfile>,
  keychain: {} as Record<string, string | undefined>,
}))
vi.mock("@agentproto/auth", async importOriginal => {
  const actual = await importOriginal<typeof import("@agentproto/auth")>()
  return {
    ...actual,
    getAuthProfile: vi.fn(async (id: string) => authProfileState.profiles[id]),
    KeychainStore: vi.fn().mockImplementation(() => ({
      read: vi.fn(async ({ path }: { path: string }) => {
        const value = authProfileState.keychain[path]
        return value !== undefined ? { value, kind: "pat" as const } : undefined
      }),
    })),
  }
})

import { spawnAgentSession, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { getDefaultHarnessPreset } from "../harness-preset-store.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import {
  createSessionsRegistry,
  type AgentSessionLike,
  type AgentStreamEvent,
} from "../sessions/sessions.js"

function fakeAgentSession(): AgentSessionLike {
  return {
    sessionId: "acp_test",
    async *send(): AsyncIterable<AgentStreamEvent> {
      return
    },
    async cancel() {},
    async close() {},
  }
}

/** An adapter with a FIXED api-key provider (e.g. openrouter) so eligibility is
 *  a clean endpoint/method match, independent of model→provider derivation. */
function depsWithProvider(
  provider: CatalogProvider,
  startSession: (...args: any[]) => Promise<AgentSessionLike>,
): SpawnAgentSessionDeps {
  const resolveAgentAdapter: AgentAdapterResolver = async () => ({
    startSession: startSession as any,
    commandPreview: "mock-adapter",
    authDescriptor: { provider },
  })
  return { registry: createSessionsRegistry({ persist: false }), resolveAgentAdapter }
}

function eligibleProfile(over: Partial<AuthProfile> = {}): AuthProfile {
  return {
    id: "openrouter-cheap",
    endpoint: "openrouter",
    method: "api-key",
    credentialRef: "or/key",
    ...over,
  }
}

describe("spawnAgentSession — harness default preset fallback", () => {
  // Reset the hoisted mock state + call history between tests so one test's
  // preset/profile setup never bleeds into the next.
  beforeEach(() => {
    presetState.value = undefined
    authProfileState.profiles = {}
    authProfileState.keychain = {}
    vi.clearAllMocks()
  })

  it("fills an unpinned access.profileRef + model from the harness default preset", async () => {
    presetState.value = {
      id: "hm-cheap",
      harnessSlug: "hermes",
      name: "Cheap",
      profileRef: "openrouter-cheap",
      defaultModel: "z-ai/glm-5.2",
      isDefault: true,
    }
    authProfileState.profiles["openrouter-cheap"] = eligibleProfile()
    authProfileState.keychain["or/key"] = "sk-or-test"

    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = depsWithProvider("openrouter", startSession)

    const result = await spawnAgentSession(deps, { adapter: "hermes", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")

    // Preset model reached the wire...
    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ model: "z-ai/glm-5.2" }))
    // ...and the preset's profile is pinned on the descriptor.
    expect(result.descriptor.accessProfile).toMatchObject({ profileRef: "openrouter-cheap" })
    // The default preset was consulted under the harness slug.
    expect(getDefaultHarnessPreset).toHaveBeenCalledWith("hermes")
    // ...and the account's origin is now explicit in the caller-visible
    // warnings (it used to be visible only in the descriptor).
    expect((result.warnings ?? []).join(" ")).toContain('default preset "hm-cheap"')
    expect((result.warnings ?? []).join(" ")).toContain('"openrouter-cheap"')
  })

  it("derived-from-model adapter (opencode) with no model runs the declared default, not the CLI's own (#3063)", async () => {
    // A model-less opencode spawn used to drop its declared default because
    // routeSelection === "derived-from-model". The CLI then ran its own
    // silent vendor default while the descriptor/usage claimed the declared
    // one — a mis-bill whose cap could never fire and a turn that looped
    // through compaction. The declared `vendor/model` ref must reach the wire.
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession: startSession as any,
      commandPreview: "opencode",
      authDescriptor: { provider: "anthropic" },
      routeSelection: "derived-from-model",
      defaultModel: "anthropic/claude-sonnet-5-5",
    } as any)
    const deps: SpawnAgentSessionDeps = {
      registry: createSessionsRegistry({ persist: false }),
      resolveAgentAdapter,
    }
    const result = await spawnAgentSession(deps, { adapter: "opencode", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(`expected spawn, got ${result.code}`)
    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ model: "anthropic/claude-sonnet-5-5" }))
  })

  it("derived-from-model adapter with no fixed provider still runs the declared default (#3063)", async () => {
    // Model-derived-API-key adapters resolve their provider from the model id;
    // authDescriptor.provider may be absent, but the declared default must
    // still reach the wire (otherwise the CLI's own silent default runs).
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession: startSession as any,
      commandPreview: "opencode",
      authDescriptor: {},
      routeSelection: "derived-from-model",
      defaultModel: "anthropic/claude-sonnet-5-5",
    } as any)
    const deps: SpawnAgentSessionDeps = {
      registry: createSessionsRegistry({ persist: false }),
      resolveAgentAdapter,
    }
    const result = await spawnAgentSession(deps, { adapter: "opencode", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(`expected spawn, got ${result.code}`)
    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ model: "anthropic/claude-sonnet-5-5" }))
  })

  it("claude-code-cloud default with no profile and no model: no access, no model", async () => {
    presetState.value = {
      id: "ccc-login",
      harnessSlug: "claude-code-cloud",
      name: "Harness login",
      isDefault: true,
    }
    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = depsWithProvider("anthropic", startSession)

    const result = await spawnAgentSession(deps, { adapter: "mock", harness: "claude-code-cloud", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(`expected spawn, got ${result.code}`)
    expect(result.descriptor.accessProfile).toBeUndefined()
    const arg = (startSession.mock.calls[0] as unknown[])[0] as Record<string, unknown>
    expect(arg.model).toBeUndefined()
  })

  it("claude-code default with no profile but a model: model sent, no access", async () => {
    presetState.value = {
      id: "cc-login",
      harnessSlug: "claude-code",
      name: "Harness login",
      defaultModel: "claude-opus-5-5",
      isDefault: true,
    }
    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = depsWithProvider("anthropic", startSession)

    const result = await spawnAgentSession(deps, { adapter: "mock", harness: "claude-code", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(`expected spawn, got ${result.code}`)
    expect(result.descriptor.accessProfile).toBeUndefined()
    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ model: "claude-opus-5-5" }))
  })

  it("an explicit profileRef that is missing is still refused", async () => {
    presetState.value = {
      id: "hm-gone",
      harnessSlug: "hermes",
      name: "Gone",
      profileRef: "no-such-profile",
      isDefault: true,
    }
    const deps = depsWithProvider("openrouter", vi.fn(async () => fakeAgentSession()))
    const result = await spawnAgentSession(deps, { adapter: "hermes", cwd: "/tmp" })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("harness_preset_profile_unavailable")
  })

  it("an explicit profileRef that is disabled is still refused", async () => {
    presetState.value = {
      id: "hm-off",
      harnessSlug: "hermes",
      name: "Off",
      profileRef: "openrouter-cheap",
      isDefault: true,
    }
    authProfileState.profiles["openrouter-cheap"] = eligibleProfile({ disabled: true })
    const deps = depsWithProvider("openrouter", vi.fn(async () => fakeAgentSession()))
    const result = await spawnAgentSession(deps, { adapter: "hermes", cwd: "/tmp" })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("harness_preset_profile_unavailable")
  })

  it("prefers the spawn's `harness` slug over `adapter` when looking up the default", async () => {
    presetState.value = undefined
    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = depsWithProvider("openrouter", startSession)

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      harness: "hermes",
      cwd: "/tmp",
    })
    expect(result.ok).toBe(true)
    expect(getDefaultHarnessPreset).toHaveBeenCalledWith("hermes")
  })

  it("a session preset that pins a profile skips the harness default entirely", async () => {
    // The harness default bills through a disabled profile: consulting it
    // would refuse the spawn, and its defaultModel would ride along with the
    // preset's profile.
    presetState.value = {
      id: "hm-cheap",
      harnessSlug: "hermes",
      name: "Cheap",
      profileRef: "openrouter-cheap",
      defaultModel: "z-ai/glm-5.2",
      isDefault: true,
    }
    authProfileState.profiles["openrouter-cheap"] = eligibleProfile({ disabled: true })
    authProfileState.profiles["openrouter-pinned"] = eligibleProfile({
      id: "openrouter-pinned",
      credentialRef: "or/pinned",
    })
    authProfileState.keychain["or/pinned"] = "sk-or-pinned"

    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = depsWithProvider("openrouter", startSession)

    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      preset: { id: "pinned", label: "Pinned", access: { profileRef: "openrouter-pinned" } },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(`expected spawn, got ${result.code}`)
    expect(result.descriptor.accessProfile).toMatchObject({ profileRef: "openrouter-pinned" })
    expect(startSession).not.toHaveBeenCalledWith(expect.objectContaining({ model: "z-ai/glm-5.2" }))
    expect(getDefaultHarnessPreset).not.toHaveBeenCalled()
  })

  it("an explicit access.profileRef wins — the harness default is never consulted", async () => {
    presetState.value = {
      id: "hm-cheap",
      harnessSlug: "hermes",
      name: "Cheap",
      profileRef: "openrouter-cheap",
      defaultModel: "z-ai/glm-5.2",
      isDefault: true,
    }
    authProfileState.profiles["openrouter-pinned"] = eligibleProfile({
      id: "openrouter-pinned",
      credentialRef: "or/pinned",
    })
    authProfileState.keychain["or/pinned"] = "sk-or-pinned"

    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = depsWithProvider("openrouter", startSession)

    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      access: { profileRef: "openrouter-pinned" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.accessProfile).toMatchObject({ profileRef: "openrouter-pinned" })
    // Short-circuited before the default lookup — the explicit pin already
    // satisfied `input.access?.profileRef`.
    expect(getDefaultHarnessPreset).not.toHaveBeenCalled()
  })

  it("an explicit model wins over the preset's defaultModel (profile still pinned)", async () => {
    presetState.value = {
      id: "hm-cheap",
      harnessSlug: "hermes",
      name: "Cheap",
      profileRef: "openrouter-cheap",
      defaultModel: "z-ai/glm-5.2",
      isDefault: true,
    }
    authProfileState.profiles["openrouter-cheap"] = eligibleProfile()
    authProfileState.keychain["or/key"] = "sk-or-test"

    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = depsWithProvider("openrouter", startSession)

    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      model: "deepseek/deepseek-v4-pro",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: "deepseek/deepseek-v4-pro" }),
    )
    expect(result.descriptor.accessProfile).toMatchObject({ profileRef: "openrouter-cheap" })
  })

  it("no default preset ⇒ the spawn is untouched (no profile pinned)", async () => {
    presetState.value = undefined
    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = depsWithProvider("openrouter", startSession)

    const result = await spawnAgentSession(deps, { adapter: "hermes", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.accessProfile).toBeUndefined()
  })

  it("fails early, before spawning, when the default preset's profile is disabled", async () => {
    presetState.value = {
      id: "hm-cheap",
      harnessSlug: "hermes",
      name: "Cheap",
      profileRef: "openrouter-cheap",
      defaultModel: "z-ai/glm-5.2",
      isDefault: true,
    }
    authProfileState.profiles["openrouter-cheap"] = eligibleProfile({ disabled: true })

    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = depsWithProvider("openrouter", startSession)

    const result = await spawnAgentSession(deps, { adapter: "hermes", cwd: "/tmp" })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("harness_preset_profile_unavailable")
    expect(result.message).toContain('"hm-cheap"')
    expect(result.message).toContain("hermes")
    expect(result.message).toContain('"openrouter-cheap"')
    expect(result.message).toContain("disabled")
    expect(startSession).not.toHaveBeenCalled()
  })

  it("a default preset on an account slot bills the profile the slot points at now", async () => {
    presetState.value = {
      id: "hm-slot",
      harnessSlug: "hermes",
      name: "Slot",
      profileRef: "slot:or-primary",
      defaultModel: "z-ai/glm-5.2",
      isDefault: true,
    }
    authProfileState.profiles["openrouter-cheap"] = eligibleProfile()
    authProfileState.keychain["or/key"] = "sk-or-test"
    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = {
      ...depsWithProvider("openrouter", startSession),
      loadAccountSlots: async () => ({ "or-primary": "openrouter-cheap" }),
    }

    const result = await spawnAgentSession(deps, { adapter: "hermes", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.accessProfile).toMatchObject({ profileRef: "openrouter-cheap" })
    expect(result.descriptor.accessSlot).toBe("or-primary")
  })

  it("a default preset on an unknown slot fails early, naming the preset and the slot", async () => {
    presetState.value = {
      id: "hm-slot",
      harnessSlug: "hermes",
      name: "Slot",
      profileRef: "slot:or-primary",
      defaultModel: "z-ai/glm-5.2",
      isDefault: true,
    }
    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = { ...depsWithProvider("openrouter", startSession), loadAccountSlots: async () => ({}) }

    const result = await spawnAgentSession(deps, { adapter: "hermes", cwd: "/tmp" })
    expect(result).toMatchObject({ ok: false, code: "harness_preset_profile_unavailable" })
    if (result.ok) throw new Error("expected failure")
    expect(result.message).toMatch(/"hm-slot".*or-primary.*not defined/)
    expect(startSession).not.toHaveBeenCalled()
  })

  it("folds an `auth.profile` alias into access.profileRef and warns", async () => {
    // The harness default is a DIFFERENT profile: the alias must win, so the
    // default preset must never be consulted.
    presetState.value = {
      id: "hm-cheap",
      harnessSlug: "hermes",
      name: "Cheap",
      profileRef: "openrouter-default",
      defaultModel: "z-ai/glm-5.2",
      isDefault: true,
    }
    authProfileState.profiles["openrouter-cheap"] = eligibleProfile()
    authProfileState.keychain["or/key"] = "sk-or-test"
    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = depsWithProvider("openrouter", startSession)

    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      auth: { profile: "openrouter-cheap" } as any,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(`expected spawn, got ${result.code}`)
    expect(result.descriptor.accessProfile).toMatchObject({ profileRef: "openrouter-cheap" })
    expect(getDefaultHarnessPreset).not.toHaveBeenCalled()
    expect((result.warnings ?? []).join(" ")).toContain("deprecated alias")
    expect((result.warnings ?? []).join(" ")).toContain('"openrouter-cheap"')
  })

  it("refuses two different profiles named at once (access vs auth alias)", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = depsWithProvider("openrouter", startSession)

    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      access: { profileRef: "openrouter-pinned" },
      auth: { profile: "openrouter-cheap" } as any,
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("access_profile_conflict")
    expect(result.message).toContain("openrouter-pinned")
    expect(result.message).toContain("openrouter-cheap")
    expect(startSession).not.toHaveBeenCalled()
  })

  it("refuses an auth alias alongside an ordered access.profileRefs list", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = depsWithProvider("openrouter", startSession)

    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      access: { profileRefs: ["openrouter-pinned"] },
      auth: { profile: "openrouter-cheap" } as any,
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("access_profile_conflict")
    expect(result.message).toContain("access.profileRefs")
    expect(startSession).not.toHaveBeenCalled()
  })

  it("warns about an unknown auth key and still applies the profile alias", async () => {
    authProfileState.profiles["openrouter-cheap"] = eligibleProfile()
    authProfileState.keychain["or/key"] = "sk-or-test"
    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = depsWithProvider("openrouter", startSession)

    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      auth: { profile: "openrouter-cheap", smuggled: 1 } as any,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(`expected spawn, got ${result.code}`)
    expect(result.descriptor.accessProfile).toMatchObject({ profileRef: "openrouter-cheap" })
    expect((result.warnings ?? []).join(" ")).toContain("`smuggled`")
  })

  it("fails early, before spawning, when the default preset's profile no longer exists", async () => {
    presetState.value = {
      id: "hm-cheap",
      harnessSlug: "hermes",
      name: "Cheap",
      profileRef: "openrouter-ghost",
      defaultModel: "z-ai/glm-5.2",
      isDefault: true,
    }
    // No entry in authProfileState.profiles for "openrouter-ghost" — deleted
    // since the preset was created.

    const startSession = vi.fn(async () => fakeAgentSession())
    const deps = depsWithProvider("openrouter", startSession)

    const result = await spawnAgentSession(deps, { adapter: "hermes", cwd: "/tmp" })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("harness_preset_profile_unavailable")
    expect(result.message).toContain('"openrouter-ghost"')
    expect(result.message).toContain("missing")
    expect(startSession).not.toHaveBeenCalled()
  })
})
