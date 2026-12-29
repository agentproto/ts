/**
 * Row 1(b): when a derived-from-model harness rejects the requested model
 * because it has no usable credential/profile, the caller must be told WHICH
 * part is missing (access profile vs model id) and what CAN serve the model
 * (harnesses and/or access-profile names — never a credential or fingerprint).
 */

import { describe, it, expect, vi, beforeEach } from "vitest"
import type { AuthProfile } from "@agentproto/auth"

const storeKeys = vi.hoisted(() => ({ value: {} as Record<string, string | undefined> }))
vi.mock("../accounts/providers-store.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../accounts/providers-store.js")>()
  return { ...actual, getProviderKey: vi.fn(async (p: string) => storeKeys.value[p]) }
})

const authProfileState = vi.hoisted(() => ({
  profiles: {} as Record<string, AuthProfile>,
}))
vi.mock("@agentproto/auth", async importOriginal => {
  const actual = await importOriginal<typeof import("@agentproto/auth")>()
  return {
    ...actual,
    listAuthProfiles: vi.fn(async () => Object.values(authProfileState.profiles)),
    getAuthProfile: vi.fn(async (id: string) => authProfileState.profiles[id]),
  }
})

import {
  buildCatalogModels,
  type CatalogAdapterInput,
} from "../catalog-models.js"
import { spawnAgentSession, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import type { AdapterAuthDescriptor } from "../config/spawn-defaults.js"

const MODEL = "openrouter/deepseek/deepseek-v4-pro"
const OPENCODE_DESC: AdapterAuthDescriptor = { modelDerivedApiKey: true }

const OPENCODE_ADAPTER: CatalogAdapterInput = {
  slug: "opencode",
  routeSelection: "derived-from-model",
  authDescriptor: OPENCODE_DESC,
  models: [{ id: MODEL, provider: "openrouter" }],
}

function catalogWith(profiles: AuthProfile[]) {
  return () =>
    Promise.resolve(
      buildCatalogModels({ adapters: [OPENCODE_ADAPTER], profiles }),
    )
}

function deps(
  modelRejected: string,
  opts: { catalog?: SpawnAgentSessionDeps["listCatalogModels"]; profiles?: AuthProfile[] } = {},
) {
  const startSession = vi.fn(async () => {
    throw new Error(
      `npx: refusing to start on the default model — the requested model "${modelRejected}" was not applied (Invalid params: model not found: ${modelRejected}).`,
    )
  })
  const resolveAgentAdapter: AgentAdapterResolver = async () => ({
    startSession: startSession as never,
    commandPreview: "mock-adapter",
    defaultModel: MODEL,
    routeSelection: "derived-from-model",
    authDescriptor: OPENCODE_DESC,
  })
  const registry = createSessionsRegistry({ persist: false })
  const spawnDeps: SpawnAgentSessionDeps = {
    registry,
    resolveAgentAdapter,
    loadDefaultsConfig: async () => undefined,
    ...(opts.catalog ? { listCatalogModels: opts.catalog } : {}),
    listAgentAdapters: async () => [{ slug: "opencode" }, { slug: "hermes" }] as never,
  }
  return { spawnDeps, startSession }
}

beforeEach(() => {
  storeKeys.value = {}
  authProfileState.profiles = {}
})

describe("agent_start — model/profile refusal clarity", () => {
  it("a model that needs an access profile names the profile(s) that can serve it", async () => {
    const profile: AuthProfile = {
      id: "openrouter-main",
      endpoint: "openrouter",
      method: "api-key",
      credentialRef: "secret-slot-never-shown",
    }
    authProfileState.profiles = { "openrouter-main": profile }
    const { spawnDeps } = deps(MODEL, { catalog: catalogWith([profile]), profiles: [profile] })

    const result = await spawnAgentSession(spawnDeps, {
      adapter: "opencode",
      cwd: "/tmp",
      model: MODEL,
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.message).toContain(MODEL)
    expect(result.message).toMatch(/access profile/i)
    expect(result.message).toContain("openrouter-main")
    expect(result.message).toContain("opencode")
    expect(result.message).not.toContain("secret-slot-never-shown")
  })

  it("an unknown model is reported as an unknown model, not a missing profile", async () => {
    const { spawnDeps } = deps("totally-made-up-xyz-model", { catalog: catalogWith([]) })

    const result = await spawnAgentSession(spawnDeps, {
      adapter: "opencode",
      cwd: "/tmp",
      model: "totally-made-up-xyz-model",
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.message).toContain("totally-made-up-xyz-model")
    expect(result.message).toMatch(/unknown model/i)
    expect(result.message).not.toMatch(/needs an access profile/i)
  })

  it("when no stored profile can serve the model, says no usable access profile and lists harnesses", async () => {
    const profile: AuthProfile = {
      id: "anthropic-only",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "secret-slot-never-shown",
    }
    authProfileState.profiles = { "anthropic-only": profile }
    const { spawnDeps } = deps(MODEL, { catalog: catalogWith([profile]), profiles: [profile] })

    const result = await spawnAgentSession(spawnDeps, {
      adapter: "opencode",
      cwd: "/tmp",
      model: MODEL,
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.message).toContain(MODEL)
    expect(result.message).toMatch(/no usable access profile/i)
    expect(result.message).toContain("opencode")
    expect(result.message).not.toContain("secret-slot-never-shown")
  })
})
