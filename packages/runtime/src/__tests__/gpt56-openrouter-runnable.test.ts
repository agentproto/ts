/**
 * The OpenRouter-routed OpenAI `gpt-5.6` series (`gpt-5.6-luna` / `gpt-5.6-sol`
 * / `gpt-5.6-terra`, each with a `-pro` variant) must be SELECTABLE in the
 * vscode "+" picker AND LAUNCHABLE through an OpenRouter api-key profile.
 *
 * These ids are served by OpenRouter as `openai/gpt-5.6-*` and land in the
 * generated pricing catalog (`openrouter-routes.generated.ts`, keyed
 * `openai/gpt-5.6-*`, `provider:"openrouter"`). They are NOT curated by any
 * harness adapter — their `buildCatalogModels` rows carry `adapters:[]` — so
 * this file proves the two surfaces that do NOT depend on adapter curation:
 *
 *  1. Enumeration (picker visibility) — `buildCatalogProviderModels`.
 *  2. Wallet/route eligibility (the launch gate) — `serviceableModelRoutes` +
 *     `checkModelWalletEligibility`, and the same predicate through the real
 *     `buildCatalogModels` join and the `spawnAgentSession` money-safety guard.
 *
 * Everything rides the REAL regenerated catalog data (no injected pricing
 * fixture), so a future catalog refresh that dropped/repriced the series would
 * redden these.
 */

import { describe, it, expect, vi, beforeEach } from "vitest"
import type { AuthProfile } from "@agentproto/auth"
import {
  buildCatalogModels,
  serviceableModelRoutes,
  checkModelWalletEligibility,
  type CatalogAdapterInput,
} from "../catalog-models.js"
import { buildCatalogProviderModels } from "../catalog-provider-models.js"

// Deterministic providers.json api-key lookup (the resolver's store source),
// mirroring spawn-model-eligibility.test.ts — never touch the real
// ~/.agentproto file.
const storeKeys = vi.hoisted(() => ({ value: {} as Record<string, string | undefined> }))
vi.mock("../accounts/providers-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../accounts/providers-store.js")>()
  return { ...actual, getProviderKey: vi.fn(async (p: string) => storeKeys.value[p]) }
})

import { spawnAgentSession, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { AgentSessionLike, AgentStreamEvent } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import type { AdapterAuthDescriptor } from "../config/spawn-defaults.js"

// The three base products + their `-pro` variants. No prices pinned here —
// OpenRouter's live numbers for this series have drifted (and broken a
// hardcoded pin) more than once. This file only proves each row is
// genuinely priced and that the buildCatalogModels join carries the SAME
// price the picker enumeration shows — not what OpenRouter charges this
// week. For the actual numbers, see the snapshot in
// packages/model-catalog/src/__tests__/catalog.test.ts.
const GPT56 = [
  "gpt-5.6-luna",
  "gpt-5.6-luna-pro",
  "gpt-5.6-sol",
  "gpt-5.6-sol-pro",
  "gpt-5.6-terra",
  "gpt-5.6-terra-pro",
] as const

const openrouterKey: AuthProfile = {
  id: "personal-openrouter",
  endpoint: "openrouter",
  method: "api-key",
  credentialRef: "ref-or",
}

function findRoute(
  response: ReturnType<typeof buildCatalogModels>,
  vendor: string,
  product: string,
  route: string,
) {
  const v = response.vendors.find(x => x.vendor === vendor)
  const p = v?.products.find(x => x.product === product)
  return p?.routes.find(r => r.route === route)
}

describe("gpt-5.6 series — picker visibility (buildCatalogProviderModels)", () => {
  it("the OpenRouter provider enumeration lists every gpt-5.6 product with pricing", () => {
    const res = buildCatalogProviderModels({ endpoint: "openrouter" })
    expect(res.provider).toBe("openrouter")
    for (const product of GPT56) {
      const row = res.models.find(m => m.id === `openai/${product}`)
      expect(row, `openai/${product} must appear in the "+" picker`).toBeDefined()
      expect(row?.route).toBe("openrouter")
      expect(row?.pricing?.inPer1M).toBeGreaterThan(0)
      expect(row?.pricing?.outPer1M).toBeGreaterThan(0)
    }
  })
})

describe("gpt-5.6 series — wallet/route eligibility (the launch gate)", () => {
  it("serviceableModelRoutes resolves the series to the openrouter route (bare AND @openrouter forms)", () => {
    for (const product of GPT56) {
      const bare = serviceableModelRoutes(`openai/${product}`)
      expect(bare, `openai/${product}`).toContain("openrouter")
      const pinned = serviceableModelRoutes(`openai/${product}@openrouter`)
      expect(pinned, `openai/${product}@openrouter`).toContain("openrouter")
      // NB: the series is ALSO a first-party OpenAI model (catalog.ts, provider
      // "openai"), so the native `openai` wallet legitimately bills it too — it
      // is NOT gateway-only. OpenRouter is one of several serviceable routes.
      expect(bare).toContain("openai")
    }
  })

  it("checkModelWalletEligibility ACCEPTS the series on an openrouter wallet (and the native openai wallet), REJECTS an unrelated vendor wallet", () => {
    for (const product of GPT56) {
      // The deliverable's focus: launchable through an OpenRouter api-key wallet.
      expect(checkModelWalletEligibility(`openai/${product}`, "openrouter").ok).toBe(true)
      // Also billable on its native OpenAI wallet (first-party catalog row).
      expect(checkModelWalletEligibility(`openai/${product}`, "openai").ok).toBe(true)
      // Money-safety: a wallet that genuinely cannot bill it (anthropic) is
      // rejected, and the verdict points at the real routes — openrouter among them.
      const rejected = checkModelWalletEligibility(`openai/${product}`, "anthropic")
      expect(rejected.ok).toBe(false)
      expect(rejected.suggestedRoutes).toContain("openrouter")
      expect(rejected.suggestedRoutes).not.toContain("anthropic")
    }
  })
})

describe("gpt-5.6 series — runnable through the buildCatalogModels join", () => {
  // An adapter that offers the series as explicit `@openrouter` refs (the shape
  // a harness allowlist writes for a gateway model). Even absent this, the
  // series is launchable via route+model+base_url — but curating it here proves
  // the full tree join marks it runnable with the openrouter api-key profile.
  const GATEWAY_ADAPTER: CatalogAdapterInput = {
    slug: "openrouter-gateway",
    models: GPT56.map(product => ({ id: `openai/${product}@openrouter` })),
    authDescriptor: { provider: "openrouter" },
  }

  it("gpt-5.6-sol@openrouter and gpt-5.6-luna@openrouter come back runnable:true with an OpenRouter api-key profile", () => {
    const response = buildCatalogModels({
      adapters: [GATEWAY_ADAPTER],
      profiles: [openrouterKey],
    })
    // Independent second lookup path — the join must carry the SAME price
    // the picker enumeration shows, whatever that price is this week.
    const enumerated = buildCatalogProviderModels({ endpoint: "openrouter" })
    for (const product of GPT56) {
      const route = findRoute(response, "openai", product, "openrouter")
      expect(route, `openai/${product}@openrouter`).toBeDefined()
      expect(route?.runnable).toBe(true)
      expect(route?.eligibleProfiles).toEqual(["personal-openrouter"])
      expect(route?.ref).toBe(`openai/${product}@openrouter`)
      const enumeratedRow = enumerated.models.find(m => m.id === `openai/${product}`)
      expect(route?.pricing).toEqual({
        inPer1M: enumeratedRow?.pricing?.inPer1M,
        outPer1M: enumeratedRow?.pricing?.outPer1M,
      })
    }
  })

  it("without any profile the same rows are present but non-runnable (nothing bills them)", () => {
    const response = buildCatalogModels({ adapters: [GATEWAY_ADAPTER], profiles: [] })
    const sol = findRoute(response, "openai", "gpt-5.6-sol", "openrouter")
    expect(sol).toBeDefined()
    expect(sol?.runnable).toBe(false)
    expect(sol?.eligibleProfiles).toEqual([])
  })
})

describe("gpt-5.6 series — launchable end-to-end through the spawn money-safety guard", () => {
  let acpCounter = 0
  function fakeAgentSession(): AgentSessionLike {
    return {
      sessionId: `acp_${acpCounter++}`,
      async *send(): AsyncIterable<AgentStreamEvent> {
        return
      },
      async cancel() {},
      async close() {},
    }
  }

  const CLAUDE_CODE_DESC: AdapterAuthDescriptor = {
    provider: "anthropic",
    authEnforce: "always",
    authSubscription: { setEnv: "CLAUDE_CODE_OAUTH_TOKEN" },
  }

  function makeResolver(descriptor: AdapterAuthDescriptor) {
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolver: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      defaultModel: "claude-sonnet-5",
      authDescriptor: descriptor,
    })
    return { resolver, startSession }
  }

  function deps(resolver: AgentAdapterResolver): SpawnAgentSessionDeps {
    return {
      registry: createSessionsRegistry({ persist: false }),
      resolveAgentAdapter: resolver,
      loadDefaultsConfig: async () => undefined,
    }
  }

  beforeEach(() => {
    storeKeys.value = {}
  })

  it("ACCEPTS a gpt-5.6-sol spawn on a route.gateway=openrouter api-key wallet", async () => {
    storeKeys.value = { openrouter: "sk-or-v1-testkey000000" }
    const { resolver, startSession } = makeResolver(CLAUDE_CODE_DESC)
    const result = await spawnAgentSession(deps(resolver), {
      adapter: "claude-code",
      cwd: "/tmp",
      model: "openai/gpt-5.6-sol",
      route: { gateway: "openrouter" },
      auth: { mode: "api-key" },
    })
    expect(result.ok).toBe(true)
    expect(startSession).toHaveBeenCalledTimes(1)
  })

  it("REJECTS the same gpt-5.6-sol spawn on the fixed anthropic subscription wallet (money-safety)", async () => {
    const { resolver, startSession } = makeResolver(CLAUDE_CODE_DESC)
    const result = await spawnAgentSession(deps(resolver), {
      adapter: "claude-code",
      cwd: "/tmp",
      model: "openai/gpt-5.6-sol",
      auth: { mode: "subscription", token: "sk-ant-oat01-testtoken00000" },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected rejection")
    expect(result.code).toBe("model_wallet_ineligible")
    expect(result.message).toContain('route.gateway="openrouter"')
    expect(startSession).not.toHaveBeenCalled()
  })
})
