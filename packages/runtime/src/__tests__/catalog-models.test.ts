/**
 * `buildCatalogModels` (catalog-models.ts) — the pure join behind the
 * read-only catalog/vendor endpoint (SPEC §5, `GET /catalog/models` +
 * `catalog_models`). Every assertion here fails on `main`: the module,
 * its exports, and this whole vendor/product/route join don't exist yet.
 */

import { describe, it, expect } from "vitest"
import type { AuthProfile } from "@agentproto/auth"
import { buildCatalogModels, modelWithRoute, reconcileModelRoute, resolveEffectiveRoute, type CatalogAdapterInput } from "../catalog-models.js"
import { registerBuiltinRoutes } from "../builtin-routes.js"

const CLAUDE_CODE: CatalogAdapterInput = {
  slug: "claude-code",
  models: [{ id: "claude-opus-4-8" }],
  // Direct-route billing-auth capability (spawn-defaults.ts's
  // AdapterAuthDescriptor shape): a fixed anthropic provider + subscription
  // support, mirroring the real claude-code manifest facts the auth
  // package's eligibility fixtures already document. claude-code declares
  // routeSelection: "free" in its manifest, so it gets widened gateway routes.
  authDescriptor: {
    provider: "anthropic",
    authSubscription: { setEnv: "CLAUDE_CODE_OAUTH_TOKEN" },
  },
  routeSelection: "free",
}

const HERMES: CatalogAdapterInput = {
  slug: "hermes",
  models: [{ id: "anthropic/claude-opus-4-8" }],
  // hermes presents api-key only — never oauth-bearer (SPEC §1c).
  authDescriptor: { provider: "anthropic" },
}

// A Moonshot-built model (Kimi K2), reached through claude-code's
// `moonshot` adapter mode — the mode id happens to equal the model's own
// resolved vendor here, which is exactly the case `isDirectRoute` must
// still classify as a gateway redirection, not a direct route (SPEC §1c).
const MOONSHOT_ROUTED: CatalogAdapterInput = {
  slug: "claude-code",
  models: [{ id: "moonshot/kimi-k2.7-code", mode: "moonshot" }],
  authDescriptor: { provider: "anthropic", authSubscription: { setEnv: "x" } },
}

const anthropicOauth: AuthProfile = {
  id: "jeremy-max",
  endpoint: "anthropic",
  method: "oauth-bearer",
  credentialRef: "ref-oauth",
}
const anthropicApiKey: AuthProfile = {
  id: "work-anthropic-key",
  endpoint: "anthropic",
  method: "api-key",
  credentialRef: "ref-api-key",
}
const moonshotApiKey: AuthProfile = {
  id: "personal-moonshot",
  endpoint: "moonshot",
  method: "api-key",
  credentialRef: "ref-moonshot",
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

describe("buildCatalogModels — runnable is profile-aware (SPEC §5.3)", () => {
  it("runnable:true with an eligible profile attached", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE],
      profiles: [anthropicOauth],
    })
    const route = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toEqual(["jeremy-max"])
  })

  it("runnable:false with zero profiles configured — the old bare hasKey check is subsumed, not just true/false on a bare key", () => {
    const response = buildCatalogModels({ adapters: [CLAUDE_CODE], profiles: [] })
    const route = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    expect(route?.runnable).toBe(false)
    expect(route?.eligibleProfiles).toEqual([])
  })

  it("an oauth-bearer profile is eligible for claude-code (authSubscription) but not for hermes (api-key only)", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE, HERMES],
      profiles: [anthropicOauth],
    })
    const route = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    // Both adapters curate the same (vendor, product, route) — merged into one row.
    expect(route?.adapters.sort()).toEqual(["claude-code", "hermes"])
    // hermes can't present oauth-bearer, but claude-code can — the union still runs.
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toEqual(["jeremy-max"])
  })

  it("a gateway-routed model bills the gateway's own vendor, never the underlying model vendor (SPEC §1c)", () => {
    const response = buildCatalogModels({
      adapters: [MOONSHOT_ROUTED],
      profiles: [anthropicOauth, moonshotApiKey],
    })
    const route = findRoute(response, "moonshot", "kimi-k2.7-code", "moonshot")
    expect(route).toBeDefined()
    // The Claude subscription is NOT eligible on the moonshot route.
    expect(route?.eligibleProfiles).toEqual(["personal-moonshot"])
    expect(route?.runnable).toBe(true)
    expect(route?.adapterModes).toEqual(["moonshot"])
  })

  it("a gateway route never accepts an oauth-bearer profile, even for the right vendor id", () => {
    const bogusOauthMoonshot: AuthProfile = {
      id: "bogus",
      endpoint: "moonshot",
      method: "oauth-bearer",
      credentialRef: "x",
    }
    const response = buildCatalogModels({
      adapters: [MOONSHOT_ROUTED],
      profiles: [bogusOauthMoonshot],
    })
    const route = findRoute(response, "moonshot", "kimi-k2.7-code", "moonshot")
    expect(route?.runnable).toBe(false)
    expect(route?.eligibleProfiles).toEqual([])
  })
})

describe("buildCatalogModels — first-party ids whose vendor/product COLLIDES with a router pricing key stay runnable on their own anthropic route (#688 regression)", () => {
  // `anthropic/claude-sonnet-5` and `anthropic/claude-fable-5` are keyed in the
  // OpenRouter pricing data with the SAME dash spelling Anthropic uses and
  // `provider:"openrouter"`, so `getModelProvider` resolves them to the ROUTER
  // and the direct `anthropic` route would drop out of `serviceableModelRoutes`
  // — flipping the wallet-eligibility gate and rendering these models
  // non-runnable even with an eligible anthropic subscription profile. The
  // `resolvePricingExact` restore (catalog-models.ts) re-adds the vendor route.
  // Their non-colliding siblings (`claude-opus-4-8`, `claude-haiku-4-5`) never
  // hit the collision — assert them side-by-side so a future regression can't
  // silently single out the collision ids again.
  const CLAUDE_CODE_FULL: CatalogAdapterInput = {
    slug: "claude-code",
    models: [
      { id: "claude-sonnet-5" },
      { id: "claude-fable-5" },
      { id: "claude-opus-4-8" },
      { id: "claude-haiku-4-5" },
    ],
    authDescriptor: {
      provider: "anthropic",
      authSubscription: { setEnv: "CLAUDE_CODE_OAUTH_TOKEN" },
    },
    routeSelection: "free",
  }

  for (const product of [
    "claude-sonnet-5",
    "claude-fable-5",
    "claude-opus-4-8",
    "claude-haiku-4-5",
  ]) {
    it(`${product} is runnable on its anthropic route via an oauth-bearer subscription profile`, () => {
      const response = buildCatalogModels({
        adapters: [CLAUDE_CODE_FULL],
        profiles: [anthropicOauth],
      })
      const route = findRoute(response, "anthropic", product, "anthropic")
      expect(route?.runnable).toBe(true)
      expect(route?.eligibleProfiles).toEqual(["jeremy-max"])
    })
  }
})

describe("buildCatalogModels — whole-profile disable (WS2) + per-model curation (WS3)", () => {
  it("HARD INVARIANT: output is byte-identical when profiles carry no `models`/`disabled`", () => {
    // The same profiles, once as shipped today and once explicitly asserting
    // the additive fields are absent — the full join must be deep-equal, so a
    // profile that predates WS2/WS3 keeps exactly its old eligibility.
    const adapters = [CLAUDE_CODE, HERMES, MOONSHOT_ROUTED]
    const profiles = [anthropicOauth, anthropicApiKey, moonshotApiKey]
    const baseline = buildCatalogModels({ adapters, profiles })
    const again = buildCatalogModels({
      adapters,
      // Same profiles, spread through a fresh array — no `disabled`, no `models`.
      profiles: profiles.map(p => ({ ...p })),
    })
    expect(again).toEqual(baseline)
  })

  it("a disabled profile drops every model it would service to non-runnable (WS2)", () => {
    const enabled = buildCatalogModels({ adapters: [CLAUDE_CODE], profiles: [anthropicOauth] })
    const disabled = buildCatalogModels({
      adapters: [CLAUDE_CODE],
      profiles: [{ ...anthropicOauth, disabled: true }],
    })
    expect(findRoute(enabled, "anthropic", "claude-opus-4-8", "anthropic")?.runnable).toBe(true)
    const route = findRoute(disabled, "anthropic", "claude-opus-4-8", "anthropic")
    expect(route?.runnable).toBe(false)
    expect(route?.eligibleProfiles).toEqual([])
  })

  it("an `allow` allowlist that includes the model keeps it runnable (WS3)", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE],
      profiles: [
        {
          ...anthropicApiKey,
          models: { mode: "allow", ids: ["anthropic/claude-opus-4-8"] },
        },
      ],
    })
    const route = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toEqual(["work-anthropic-key"])
  })

  it("an `allow` allowlist that excludes the model drops it to non-runnable, without disabling the profile elsewhere (WS3)", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE],
      profiles: [
        {
          ...anthropicApiKey,
          models: { mode: "allow", ids: ["anthropic/some-other-model"] },
        },
      ],
    })
    const route = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    expect(route?.runnable).toBe(false)
    expect(route?.eligibleProfiles).toEqual([])
  })

  it("an explicit `mode:\"all\"` curation is identical to no curation", () => {
    const bare = buildCatalogModels({ adapters: [CLAUDE_CODE], profiles: [anthropicApiKey] })
    const allMode = buildCatalogModels({
      adapters: [CLAUDE_CODE],
      profiles: [{ ...anthropicApiKey, models: { mode: "all", ids: [] } }],
    })
    expect(allMode).toEqual(bare)
  })
})

describe("buildCatalogModels — bare-product allowlist tolerance (WP-A)", () => {
  // The vscode "+ Models" picker writes bare pricing-catalog ids
  // (`claude-opus-4-8`) into a profile allowlist for single-vendor DIRECT
  // endpoints, not the vendor/product or route-qualified form. The read-side
  // curation gate accepts the bare product on DIRECT routes so those existing
  // allowlists work with zero data migration — but NOT on multi-vendor gateway
  // routes (openrouter/requesty), where a bare id would over-widen across
  // sibling vendors and the vendor/product form is required instead.

  it("a bare product id (`claude-opus-4-8`) keeps its model runnable", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE],
      profiles: [{ ...anthropicApiKey, models: { mode: "allow", ids: ["claude-opus-4-8"] } }],
    })
    const route = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toEqual(["work-anthropic-key"])
  })

  it("a bare product id does NOT match a multi-vendor GATEWAY route (would over-widen across sibling vendors), but the vendor/product form does", () => {
    // openrouter/requesty host the same bare product under many vendor
    // prefixes, so a bare `glm-5.2` allow must NOT admit the `z-ai/glm-5.2@openrouter`
    // gateway row — only the ref or the `vendor/product` form may.
    const bareKey: AuthProfile = {
      id: "or-bare",
      endpoint: "openrouter",
      method: "api-key",
      credentialRef: "ref-or",
      models: { mode: "allow", ids: ["glm-5.2"] },
    }
    const blocked = buildCatalogModels({ adapters: [MASTRA_AGENT], profiles: [bareKey] })
    const blockedRoute = findRoute(blocked, "z-ai", "glm-5.2", "openrouter")
    expect(blockedRoute?.runnable).toBe(false)
    expect(blockedRoute?.eligibleProfiles).toEqual([])

    const vendorProductKey: AuthProfile = {
      id: "or-vp",
      endpoint: "openrouter",
      method: "api-key",
      credentialRef: "ref-or",
      models: { mode: "allow", ids: ["z-ai/glm-5.2"] },
    }
    const allowed = buildCatalogModels({ adapters: [MASTRA_AGENT], profiles: [vendorProductKey] })
    const allowedRoute = findRoute(allowed, "z-ai", "glm-5.2", "openrouter")
    expect(allowedRoute?.runnable).toBe(true)
    expect(allowedRoute?.eligibleProfiles).toEqual(["or-vp"])
  })

  it("the `vendor/product` form still matches (no regression)", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE],
      profiles: [{ ...anthropicApiKey, models: { mode: "allow", ids: ["anthropic/claude-opus-4-8"] } }],
    })
    const route = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toEqual(["work-anthropic-key"])
  })

  it("the route-qualified `ref` form still matches (no regression)", () => {
    const openrouterKey: AuthProfile = {
      id: "or-ref",
      endpoint: "openrouter",
      method: "api-key",
      credentialRef: "ref-or",
      models: { mode: "allow", ids: ["z-ai/glm-5.2@openrouter"] },
    }
    const response = buildCatalogModels({ adapters: [MASTRA_AGENT], profiles: [openrouterKey] })
    const route = findRoute(response, "z-ai", "glm-5.2", "openrouter")
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toEqual(["or-ref"])
  })

  it("a bare id that matches nothing keeps the model blocked", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE],
      profiles: [{ ...anthropicApiKey, models: { mode: "allow", ids: ["not-a-real-model"] } }],
    })
    const route = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    expect(route?.runnable).toBe(false)
    expect(route?.eligibleProfiles).toEqual([])
  })
})

describe("buildCatalogModels — curated vs catalog-known routes (SPEC §5.1/§5.3)", () => {
  it("marks an adapter-declared route curated:true", () => {
    const response = buildCatalogModels({ adapters: [CLAUDE_CODE], profiles: [] })
    const route = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    expect(route?.curated).toBe(true)
    expect(route?.adapters).toEqual(["claude-code"])
  })

  it("widens beyond the adapter's own model list: the same product also appears on a router route, marked curated:false", () => {
    // anthropic/claude-opus-4-8 has a real Requesty route
    // (requesty-routes.generated.ts) that claude-code never declares.
    const response = buildCatalogModels({ adapters: [CLAUDE_CODE], profiles: [] })
    const product = response.vendors
      .find(v => v.vendor === "anthropic")
      ?.products.find(p => p.product === "claude-opus-4-8")
    const requesty = product?.routes.find(r => r.route === "requesty")
    expect(requesty).toBeDefined()
    expect(requesty?.curated).toBe(false)
    expect(requesty?.adapters).toEqual(["claude-code"])
    expect(requesty?.adapterModes).toEqual([])
    // The curated direct route is still present alongside it.
    const direct = product?.routes.find(r => r.route === "anthropic")
    expect(direct?.curated).toBe(true)
  })

  it("a non-curated route is still runnable given an eligible profile — it's just reached via route+model+base_url, not a specific adapter", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE],
      profiles: [{ id: "requesty-key", endpoint: "requesty", method: "api-key", credentialRef: "x" }],
    })
    const requesty = findRoute(response, "anthropic", "claude-opus-4-8", "requesty")
    expect(requesty?.runnable).toBe(true)
    expect(requesty?.eligibleProfiles).toEqual(["requesty-key"])
  })
})

describe("buildCatalogModels — per-model provider drives the billing route", () => {
  const CLAUDE_SDK_MOONSHOT: CatalogAdapterInput = {
    slug: "claude-sdk",
    models: [{ id: "kimi-k2.7-code", provider: "moonshot" }],
    authDescriptor: { provider: "anthropic", authSubscription: { setEnv: "ANTHROPIC_AUTH_TOKEN" } },
    routeSelection: "free",
  }

  it("a curated entry with provider: moonshot produces a moonshot route", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_SDK_MOONSHOT],
      profiles: [moonshotApiKey],
    })
    const route = findRoute(response, "moonshot", "kimi-k2.7-code", "moonshot")
    expect(route).toBeDefined()
    expect(route?.ref).toBe("moonshot/kimi-k2.7-code")
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toEqual(["personal-moonshot"])
    expect(route?.adapters).toEqual(["claude-sdk"])
  })

  it("the anthropic subscription is not eligible for a moonshot-routed model", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_SDK_MOONSHOT],
      profiles: [anthropicOauth, moonshotApiKey],
    })
    const route = findRoute(response, "moonshot", "kimi-k2.7-code", "moonshot")
    expect(route?.eligibleProfiles).toEqual(["personal-moonshot"])
  })

  it("a free adapter's widened openrouter route carries the adapter slug", () => {
    const freeDeepseek: CatalogAdapterInput = {
      slug: "claude-sdk",
      models: [{ id: "deepseek/deepseek-v4-pro", provider: "deepseek" }],
      authDescriptor: { provider: "anthropic", authSubscription: { setEnv: "ANTHROPIC_AUTH_TOKEN" } },
      routeSelection: "free",
    }
    const response = buildCatalogModels({ adapters: [freeDeepseek], profiles: [] })
    const openrouter = findRoute(response, "deepseek", "deepseek-v4-pro", "openrouter")
    expect(openrouter).toBeDefined()
    expect(openrouter?.curated).toBe(false)
    expect(openrouter?.adapters).toEqual(["claude-sdk"])
  })
})

describe("buildCatalogModels — fixed/derived adapters do not get widened gateway routes", () => {
  it("a fixed-provider adapter without routeSelection: free gets no widened routes", () => {
    const fixed: CatalogAdapterInput = {
      slug: "codex",
      models: [{ id: "gpt-5-codex" }],
      authDescriptor: { provider: "openai" },
      // routeSelection intentionally omitted
    }
    const response = buildCatalogModels({ adapters: [fixed], profiles: [] })
    const product = response.vendors.find(v => v.vendor === "openai")?.products.find(p => p.product === "gpt-5-codex")
    expect(product?.routes.map(r => r.route)).toEqual(["openai"])
  })

  it("a derived-from-model adapter gets no widened routes", () => {
    const derived: CatalogAdapterInput = {
      slug: "mastracode",
      models: [{ id: "anthropic/claude-sonnet-4-5" }],
      authDescriptor: { modelDerivedApiKey: true },
      routeSelection: "derived-from-model",
    }
    const response = buildCatalogModels({ adapters: [derived], profiles: [] })
    const product = response.vendors
      .find(v => v.vendor === "anthropic")
      ?.products.find(p => p.product === "claude-sonnet-4-5")
    expect(product?.routes.some(r => r.route === "openrouter")).toBe(false)
  })
})

describe("buildCatalogModels — mastracode model-derived api-key eligibility", () => {
  const MASTRACODE: CatalogAdapterInput = {
    slug: "mastracode",
    models: [
      { id: "anthropic/claude-sonnet-4-5", provider: "anthropic" },
      { id: "openai/gpt-5.1", provider: "openai" },
      { id: "openrouter/deepseek/deepseek-v4-pro", provider: "openrouter" },
    ],
    authDescriptor: {
      modelDerivedApiKey: true,
      modelProviders: {
        "anthropic/claude-sonnet-4-5": "anthropic",
        "openai/gpt-5.1": "openai",
        "openrouter/deepseek/deepseek-v4-pro": "openrouter",
      },
    },
    routeSelection: "derived-from-model",
  }

  const anthropicApiKey: AuthProfile = {
    id: "work-anthropic-key",
    endpoint: "anthropic",
    method: "api-key",
    credentialRef: "ref-anthropic-key",
  }
  const anthropicSubscription: AuthProfile = {
    id: "jeremy-max",
    endpoint: "anthropic",
    method: "oauth-bearer",
    credentialRef: "ref-oauth",
  }
  const openaiApiKey: AuthProfile = {
    id: "personal-openai",
    endpoint: "openai",
    method: "api-key",
    credentialRef: "ref-openai-key",
  }
  const openrouterApiKey: AuthProfile = {
    id: "personal-openrouter",
    endpoint: "openrouter",
    method: "api-key",
    credentialRef: "ref-openrouter-key",
  }

  it("makes an anthropic api-key profile eligible for the mastracode anthropic route", () => {
    const response = buildCatalogModels({
      adapters: [MASTRACODE],
      profiles: [anthropicApiKey],
    })
    const route = findRoute(response, "anthropic", "claude-sonnet-4-5", "anthropic")
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toEqual(["work-anthropic-key"])
  })

  it("does NOT make an anthropic subscription profile eligible for mastracode (x-api-key client — an OAT is rejected upstream)", () => {
    // This asserted the OPPOSITE before the fix: `modelDerivedApiKey` alone
    // granted oauth-bearer eligibility, so the runtime injected the
    // subscription OAT into ANTHROPIC_API_KEY and the upstream rejected it
    // as an invalid key AFTER the session was live (observed on opencode:
    // "Internal error: API key is invalid"). mastracode declares no bearer
    // surface, so a subscription profile must not light it up.
    const response = buildCatalogModels({
      adapters: [MASTRACODE],
      profiles: [anthropicSubscription],
    })
    const route = findRoute(response, "anthropic", "claude-sonnet-4-5", "anthropic")
    expect(route?.runnable).toBe(false)
    expect(route?.eligibleProfiles).toEqual([])
  })

  it("makes an anthropic subscription profile eligible for pi via its provider-scoped authSubscription — and only on anthropic models", () => {
    // pi's real shape: modelDerivedApiKey + an anthropic-only bearer door
    // (`ANTHROPIC_OAUTH_TOKEN`, pi 0.80.x --help).
    const PI: CatalogAdapterInput = {
      slug: "pi",
      models: [
        { id: "anthropic/claude-sonnet-4-5", provider: "anthropic" },
        { id: "openai/gpt-5.1", provider: "openai" },
      ],
      authDescriptor: {
        modelDerivedApiKey: true,
        authSubscription: { setEnv: "ANTHROPIC_OAUTH_TOKEN", provider: "anthropic" },
      },
      routeSelection: "derived-from-model",
    }
    const response = buildCatalogModels({
      adapters: [PI],
      profiles: [anthropicSubscription],
    })
    const anthropicRoute = findRoute(response, "anthropic", "claude-sonnet-4-5", "anthropic")
    expect(anthropicRoute?.runnable).toBe(true)
    expect(anthropicRoute?.eligibleProfiles).toEqual(["jeremy-max"])
    // The scope holds: the same subscription profile must NOT light up pi's
    // openai models (nothing reads an anthropic bearer there).
    const openaiRoute = findRoute(response, "openai", "gpt-5.1", "openai")
    expect(openaiRoute?.runnable).toBe(false)
    expect(openaiRoute?.eligibleProfiles).toEqual([])
  })

  it("makes anthropic AND openai subscription profiles eligible for a multi-surface adapter (mastracode/opencode) — each scoped to its own surface", () => {
    // mastracode/opencode's real shape: modelDerivedApiKey + an array of
    // provider-scoped file-based bearer doors, one per native OAuth login
    // (Claude Pro/Max AND ChatGPT).
    const MASTRACODE_MULTI: CatalogAdapterInput = {
      slug: "mastracode",
      models: [
        { id: "anthropic/claude-sonnet-4-5", provider: "anthropic" },
        { id: "openai/gpt-5.1", provider: "openai" },
      ],
      authDescriptor: {
        modelDerivedApiKey: true,
        authSubscription: [
          { external: true, provider: "anthropic" },
          { external: true, provider: "openai" },
        ],
      },
      routeSelection: "derived-from-model",
    }
    const openaiSubscription: AuthProfile = {
      id: "jeremy-chatgpt",
      endpoint: "openai",
      method: "oauth-bearer",
      credentialRef: "ref-oauth-openai",
    }
    const response = buildCatalogModels({
      adapters: [MASTRACODE_MULTI],
      profiles: [anthropicSubscription, openaiSubscription],
    })
    const anthropicRoute = findRoute(response, "anthropic", "claude-sonnet-4-5", "anthropic")
    expect(anthropicRoute?.runnable).toBe(true)
    expect(anthropicRoute?.eligibleProfiles).toEqual(["jeremy-max"])
    const openaiRoute = findRoute(response, "openai", "gpt-5.1", "openai")
    expect(openaiRoute?.runnable).toBe(true)
    expect(openaiRoute?.eligibleProfiles).toEqual(["jeremy-chatgpt"])
  })

  it("keeps direct-route eligibility scoped by model-derived provider", () => {
    const response = buildCatalogModels({
      adapters: [MASTRACODE],
      profiles: [anthropicApiKey, openaiApiKey],
    })
    expect(findRoute(response, "anthropic", "claude-sonnet-4-5", "anthropic")?.eligibleProfiles).toEqual([
      "work-anthropic-key",
    ])
    expect(findRoute(response, "openai", "gpt-5.1", "openai")?.eligibleProfiles).toEqual(["personal-openai"])
  })

  it("makes an openrouter api-key profile eligible for an openrouter-routed mastracode model", () => {
    const response = buildCatalogModels({
      adapters: [MASTRACODE],
      profiles: [openrouterApiKey],
    })
    const route = findRoute(response, "deepseek", "deepseek-v4-pro", "openrouter")
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toEqual(["personal-openrouter"])
  })
})

describe("buildCatalogModels — model-derived api-key adapters (opencode)", () => {
  const opencodeAdapter = (models: CatalogAdapterInput["models"]): CatalogAdapterInput => ({
    slug: "opencode",
    models,
    authDescriptor: { modelDerivedApiKey: true },
    routeSelection: "derived-from-model",
  })

  it("makes a direct Anthropic route runnable when an anthropic api-key profile exists", () => {
    const response = buildCatalogModels({
      adapters: [opencodeAdapter([{ id: "anthropic/claude-sonnet-4-5", provider: "anthropic" }])],
      profiles: [anthropicApiKey],
    })
    const route = findRoute(response, "anthropic", "claude-sonnet-4-5", "anthropic")
    expect(route).toBeDefined()
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toContain("work-anthropic-key")
    expect(route?.curated).toBe(true)
    expect(route?.adapters).toContain("opencode")
  })

  it("leaves a direct route unrunnable when no matching profile exists", () => {
    const response = buildCatalogModels({
      adapters: [opencodeAdapter([{ id: "anthropic/claude-sonnet-4-5", provider: "anthropic" }])],
      profiles: [],
    })
    const route = findRoute(response, "anthropic", "claude-sonnet-4-5", "anthropic")
    expect(route?.runnable).toBe(false)
    expect(route?.eligibleProfiles).toEqual([])
  })

  it("treats an explicit OpenRouter model as a gateway route (api-key only)", () => {
    const openrouterKey: AuthProfile = {
      id: "personal-openrouter",
      endpoint: "openrouter",
      method: "api-key",
      credentialRef: "ref-openrouter",
    }
    const response = buildCatalogModels({
      adapters: [opencodeAdapter([{ id: "openrouter/anthropic/claude-sonnet-4-5", provider: "openrouter" }])],
      profiles: [openrouterKey],
    })
    const route = findRoute(response, "anthropic", "claude-sonnet-4-5", "openrouter")
    expect(route).toBeDefined()
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toContain("personal-openrouter")
  })
})

describe("buildCatalogModels — query filters", () => {
  it("?adapter= keeps only routes reachable via that adapter slug", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE, HERMES],
      profiles: [],
      query: { adapter: "hermes" },
    })
    // Both adapters curate this exact route, so it survives the filter —
    // its `adapters` list still names both, honestly reporting who else
    // can also reach it.
    const route = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    expect(route?.adapters).toContain("hermes")
    // The widened, adapter-less requesty route has no adapter at all, so it
    // drops out under an `adapter` filter.
    const requesty = findRoute(response, "anthropic", "claude-opus-4-8", "requesty")
    expect(requesty).toBeUndefined()
  })

  it("?vendor= keeps only that vendor's entry", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE, MOONSHOT_ROUTED],
      profiles: [],
      query: { vendor: "anthropic" },
    })
    expect(response.vendors.map(v => v.vendor)).toEqual(["anthropic"])
  })

  it("?route= keeps only routes with that route id", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE],
      profiles: [],
      query: { route: "requesty" },
    })
    const product = response.vendors
      .find(v => v.vendor === "anthropic")
      ?.products.find(p => p.product === "claude-opus-4-8")
    expect(product?.routes.map(r => r.route)).toEqual(["requesty"])
  })

  it("?runnableOnly=true drops every unrunnable route, and drops empty products/vendors entirely", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE],
      profiles: [], // no profiles at all ⇒ nothing is runnable
      query: { runnableOnly: true },
    })
    expect(response.vendors).toEqual([])
  })

  it("?runnableOnly=true keeps a vendor/product when at least one of its routes is runnable", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE],
      profiles: [anthropicOauth],
      query: { runnableOnly: true },
    })
    const product = response.vendors
      .find(v => v.vendor === "anthropic")
      ?.products.find(p => p.product === "claude-opus-4-8")
    expect(product?.routes.every(r => r.runnable)).toBe(true)
    expect(product?.routes.find(r => r.route === "anthropic")).toBeDefined()
  })
})

describe("buildCatalogModels — pricing + ref enrichment", () => {
  it("resolves a bare adapter-declared id to a priced vendor/product ref", () => {
    const response = buildCatalogModels({ adapters: [CLAUDE_CODE], profiles: [] })
    const route = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    expect(route?.ref).toBe("anthropic/claude-opus-4-8")
    expect(route?.pricing).toEqual({
      inPer1M: 5.0,
      outPer1M: 25.0,
      cacheReadMultiplier: 0.1,
      cacheWriteMultiplier: 1.25,
      cacheWrite1hMultiplier: 2,
    })
  })

  it("exposes cache multipliers only when the provider publishes them", () => {
    const response = buildCatalogModels({ adapters: [CLAUDE_CODE], profiles: [] })
    const cached = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    expect(cached?.pricing).toMatchObject({
      inPer1M: 5.0,
      outPer1M: 25.0,
      cacheReadMultiplier: 0.1,
      cacheWriteMultiplier: 1.25,
      cacheWrite1hMultiplier: 2,
    })

    const plainResponse = buildCatalogModels({
      adapters: [{ slug: "x", models: [{ id: "openrouter/deepseek/deepseek-chat" }] }],
      profiles: [],
    })
    const plain = findRoute(plainResponse, "deepseek", "deepseek-chat", "openrouter")
    expect(plain?.pricing).not.toBeNull()
    expect(plain?.pricing).not.toHaveProperty("cacheReadMultiplier")
    expect(plain?.pricing).not.toHaveProperty("cacheWriteMultiplier")
    expect(plain?.pricing).not.toHaveProperty("cacheWrite1hMultiplier")
    expect(plain?.pricing).not.toHaveProperty("reasoning")
  })

  it("an unknown model id still gets a vendor via the id-prefix heuristic, with no pricing", () => {
    const response = buildCatalogModels({
      adapters: [{ slug: "x", models: [{ id: "claude-totally-made-up" }] }],
      profiles: [],
    })
    const route = findRoute(response, "anthropic", "claude-totally-made-up", "anthropic")
    expect(route).toBeDefined()
    expect(route?.pricing).toBeNull()
  })
})

// The regression this PR closes: a router-prefixed Mastra id like
// `openrouter/z-ai/glm-5.2` (adapters/mastra-agent/src/index.ts:78) is a
// 3-segment `<router>/<vendor>/<product>` string. `parseModelRef` splits on
// the FIRST `/` and rejects a product still holding one, so before the fix
// this threw `InvalidModelRefError` and 500'd the WHOLE catalog. These
// fixtures mirror mastra-agent's real `models.allowed`.
const MASTRA_AGENT: CatalogAdapterInput = {
  slug: "mastra-agent",
  models: [
    { id: "openrouter/z-ai/glm-5.2" },
    { id: "openrouter/deepseek/deepseek-v4-pro" },
    { id: "openai/gpt-5" },
  ],
  // OpenRouter/OpenAI api-key gateway — never subscription (SPEC §1c).
  authDescriptor: { provider: "openrouter" },
}

describe("buildCatalogModels — router-prefixed OpenRouter ids (regression)", () => {
  it("does not throw on the exact id that crashed the endpoint", () => {
    expect(() =>
      buildCatalogModels({ adapters: [MASTRA_AGENT], profiles: [] }),
    ).not.toThrow()
  })

  it("represents `openrouter/z-ai/glm-5.2` as the canonical z-ai/glm-5.2@openrouter row", () => {
    const response = buildCatalogModels({ adapters: [MASTRA_AGENT], profiles: [] })
    // vendor z-ai, product glm-5.2, route openrouter — NOT the 3-segment
    // `openrouter/z-ai/glm-5.2` mangling, and NOT dropped from the catalog.
    const route = findRoute(response, "z-ai", "glm-5.2", "openrouter")
    expect(route).toBeDefined()
    expect(route?.ref).toBe("z-ai/glm-5.2@openrouter")
    expect(route?.curated).toBe(true)
    expect(route?.adapters).toContain("mastra-agent")
    // Priced from the REAL committed OpenRouter snapshot
    // (openrouter-routes.generated.ts, keyed `z-ai/glm-5.2`).
    expect(route?.pricing).not.toBeNull()
    expect(route?.pricing?.inPer1M).toBeGreaterThan(0)
  })

  it("resolves the second router-prefixed id (`openrouter/deepseek/deepseek-v4-pro`) too", () => {
    const response = buildCatalogModels({ adapters: [MASTRA_AGENT], profiles: [] })
    const route = findRoute(response, "deepseek", "deepseek-v4-pro", "openrouter")
    expect(route).toBeDefined()
    expect(route?.ref).toBe("deepseek/deepseek-v4-pro@openrouter")
  })

  it("keeps an OpenRouter id whose product has no snapshot pricing as a valid, unpriced row", () => {
    // A router-prefixed id for a product NOT in the OpenRouter snapshot must
    // still surface as a valid `<vendor>/<product>@openrouter` row (parsed,
    // just unpriced) rather than being dropped or crashing.
    const response = buildCatalogModels({
      adapters: [
        { slug: "x", models: [{ id: "openrouter/z-ai/glm-does-not-exist" }] },
      ],
      profiles: [],
    })
    const route = findRoute(response, "z-ai", "glm-does-not-exist", "openrouter")
    expect(route).toBeDefined()
    expect(route?.ref).toBe("z-ai/glm-does-not-exist@openrouter")
    expect(route?.pricing).toBeNull()
  })

  it("leaves a 2-segment direct id (`openai/gpt-5`) as a direct-route row", () => {
    const response = buildCatalogModels({ adapters: [MASTRA_AGENT], profiles: [] })
    const route = findRoute(response, "openai", "gpt-5", "openai")
    expect(route).toBeDefined()
    expect(route?.ref).toBe("openai/gpt-5")
  })

  it("marks the z-ai/glm route runnable for an openrouter api-key profile", () => {
    const openrouterKey: AuthProfile = {
      id: "personal-openrouter",
      endpoint: "openrouter",
      method: "api-key",
      credentialRef: "ref-or",
    }
    const response = buildCatalogModels({
      adapters: [MASTRA_AGENT],
      profiles: [openrouterKey],
    })
    const route = findRoute(response, "z-ai", "glm-5.2", "openrouter")
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toContain("personal-openrouter")
  })

  it("never lets one unparseable id 500 the response — a garbage id is skipped-in-place, siblings survive", () => {
    // An id normalization can't rescue (unknown 3-segment prefix) must not
    // throw: it degrades to a best-effort row and the good rows still build.
    const response = buildCatalogModels({
      adapters: [
        {
          slug: "weird",
          models: [{ id: "notaroute/z-ai/glm-5.2" }, { id: "openrouter/z-ai/glm-5.2" }],
        },
      ],
      profiles: [],
    })
    expect(findRoute(response, "z-ai", "glm-5.2", "openrouter")).toBeDefined()
  })
})

describe("buildCatalogModels — multiModel + servable-models-per-route (WP1 / SPEC §3)", () => {
  // Two Anthropic products on the direct `anthropic` route + one Kimi routed
  // through the single-model `moonshot` gateway mode.
  const MULTI: CatalogAdapterInput = {
    slug: "claude-code",
    models: [
      { id: "claude-opus-4-8" },
      { id: "claude-sonnet-5" },
      { id: "moonshot/kimi-k2.7-code", mode: "moonshot" },
    ],
    authDescriptor: { provider: "anthropic", authSubscription: { setEnv: "x" } },
  }

  it("marks a route serving >1 distinct model multiModel:true", () => {
    const response = buildCatalogModels({ adapters: [MULTI], profiles: [] })
    expect(findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")?.multiModel).toBe(true)
    expect(findRoute(response, "anthropic", "claude-sonnet-5", "anthropic")?.multiModel).toBe(true)
  })

  it("marks a single-model gateway route multiModel:false (drives tier pinning, SPEC §5.3)", () => {
    const response = buildCatalogModels({ adapters: [MULTI], profiles: [] })
    const kimi = findRoute(response, "moonshot", "kimi-k2.7-code", "moonshot")
    expect(kimi).toBeDefined()
    expect(kimi?.multiModel).toBe(false)
  })

  it("exposes servable-models-per-route in the top-level, route-sorted `routes` index (SPEC §3.9)", () => {
    const response = buildCatalogModels({ adapters: [MULTI], profiles: [] })
    const anthropic = response.routes.find(r => r.route === "anthropic")
    expect(anthropic?.multiModel).toBe(true)
    expect(anthropic?.servableModels).toEqual(
      expect.arrayContaining(["anthropic/claude-opus-4-8", "anthropic/claude-sonnet-5"]),
    )
    const moonshot = response.routes.find(r => r.route === "moonshot")
    expect(moonshot?.servableModels).toEqual(["moonshot/kimi-k2.7-code"])
    expect(moonshot?.multiModel).toBe(false)
    // The index is sorted by route id.
    const ids = response.routes.map(r => r.route)
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)))
  })

  it("counts a product served by several adapters once (dedup by vendor/product)", () => {
    // Two adapters both curate anthropic/claude-opus-4-8 on the direct route:
    // it's one servable model, so a lone shared product must NOT read as
    // multiModel just because two adapters offer it.
    const response = buildCatalogModels({
      adapters: [
        { slug: "claude-code", models: [{ id: "claude-opus-4-8" }] },
        { slug: "claude-sdk", models: [{ id: "claude-opus-4-8" }] },
      ],
      profiles: [],
    })
    const anthropic = response.routes.find(r => r.route === "anthropic")
    expect(anthropic?.servableModels).toEqual(["anthropic/claude-opus-4-8"])
    expect(anthropic?.multiModel).toBe(false)
    expect(findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")?.multiModel).toBe(false)
  })

  it("keeps multiModel intrinsic — a route shared across vendors stays multiModel under a vendor filter", () => {
    // openrouter serves BOTH z-ai/glm-5.2 and deepseek/deepseek-v4-pro across
    // the full join. Filtering the tree to one vendor must not flip the
    // route's multiModel: the count is the route's real capacity, not a view
    // of the filtered result.
    const filtered = buildCatalogModels({
      adapters: [MASTRA_AGENT],
      profiles: [],
      query: { vendor: "z-ai" },
    })
    expect(filtered.vendors.map(v => v.vendor)).toEqual(["z-ai"])
    expect(findRoute(filtered, "z-ai", "glm-5.2", "openrouter")?.multiModel).toBe(true)
    // The unfiltered `routes` index still reports openrouter as multiModel.
    expect(filtered.routes.find(r => r.route === "openrouter")?.multiModel).toBe(true)
  })
})

describe("buildCatalogModels — catalog↔spawn wallet-eligibility parity (SPEC §1c)", () => {
  // claude-opus-4.7 is curated by claude-code (a real Anthropic-vendor id
  // reachable through the adapter's model list) but bills ONLY openrouter/
  // requesty in the pricing catalog: its OpenRouter route key `anthropic/
  // claude-opus-4.7` carries NO first-party bare pricing entry (Anthropic's own
  // dash-form ids are `claude-opus-4-8` etc.), so the direct anthropic SDK
  // genuinely cannot serve it — the exact gateway-only-model-on-a-fixed-
  // subscription-wallet shape the spawn guard (`checkModelWalletEligibility`,
  // session-spawn.ts:1143) rejects with `model_wallet_ineligible`. Before that
  // guard the catalog reported the direct anthropic route as runnable, which
  // then 500'd on a real spawn.
  //
  // NB: a first-party id whose `<vendor>/<product>` form COLLIDES with a router
  // key (claude-sonnet-5 / claude-fable-5 — SAME dash spelling) is the OPPOSITE
  // case: it IS serviceable on the direct anthropic route and MUST stay
  // runnable. See the "first-party ↔ router-key collision" describe below.
  const CLAUDE_CODE_GATEWAY_ONLY: CatalogAdapterInput = {
    slug: "claude-code",
    models: [{ id: "claude-opus-4.7" }],
    authDescriptor: {
      provider: "anthropic",
      authSubscription: { setEnv: "CLAUDE_CODE_OAUTH_TOKEN" },
    },
    routeSelection: "free",
  }

  it("a gateway-only model is NOT runnable on its adapter's direct (fixed-wallet) route — matches the spawn 500", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE_GATEWAY_ONLY],
      profiles: [anthropicOauth, anthropicApiKey],
    })
    const direct = findRoute(response, "anthropic", "claude-opus-4.7", "anthropic")
    expect(direct).toBeDefined()
    expect(direct?.runnable).toBe(false)
    expect(direct?.eligibleProfiles).toEqual([])
  })

  it("the same gateway-only model stays runnable on the router route it actually bills", () => {
    const openrouterKey: AuthProfile = {
      id: "openrouter-key",
      endpoint: "openrouter",
      method: "api-key",
      credentialRef: "ref-openrouter",
    }
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE_GATEWAY_ONLY],
      profiles: [openrouterKey],
    })
    const openrouter = findRoute(response, "anthropic", "claude-opus-4.7", "openrouter")
    expect(openrouter).toBeDefined()
    expect(openrouter?.runnable).toBe(true)
    expect(openrouter?.eligibleProfiles).toEqual(["openrouter-key"])
  })

  it("a genuinely sub-serviceable model (claude-sonnet-5) is unaffected — keeps its direct-route profiles", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE],
      profiles: [anthropicOauth, anthropicApiKey],
    })
    const direct = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    expect(direct?.runnable).toBe(true)
    expect(direct?.eligibleProfiles.sort()).toEqual(["jeremy-max", "work-anthropic-key"])
  })

  it("a moonshot-mode route whose mode id coincidentally equals its vendor is NOT gated (explicit gateway naming, never second-guessed)", () => {
    const response = buildCatalogModels({
      adapters: [MOONSHOT_ROUTED],
      profiles: [moonshotApiKey],
    })
    const moonshot = findRoute(response, "moonshot", "kimi-k2.7-code", "moonshot")
    expect(moonshot?.runnable).toBe(true)
    expect(moonshot?.eligibleProfiles).toEqual(["personal-moonshot"])
  })
})

// Route-authority parity (the `picker-route-wallet` bug): `catalog_models`
// queried WITH an adapter must project each route's `eligibleProfiles` through
// THAT adapter's real auth descriptor — the same `spawnEligibilityManifest`
// tiers `resolveAccessProfileAuth` resolves — never the route-level synthetic
// manifest, which unions auth methods across EVERY adapter curating the route.
// Without the adapter grounding the catalog offered profiles the named
// adapter's spawn then refused with `access_profile_ineligible`.
describe("buildCatalogModels — adapter-grounded eligibleProfiles (route-authority parity)", () => {
  const codexOpenai: AuthProfile = {
    id: "codex-openai",
    endpoint: "openai",
    method: "oauth-bearer",
    credentialRef: "ref-codex-openai",
  }
  const claudeSubs: AuthProfile = {
    id: "claude-team",
    endpoint: "anthropic",
    method: "oauth-bearer",
    credentialRef: "ref-claude-subs",
  }
  const openaiApiKey: AuthProfile = {
    id: "personal-openai",
    endpoint: "openai",
    method: "api-key",
    credentialRef: "ref-openai-key",
  }

  // A model-derived adapter that presents api-key on EVERY route but no
  // subscription surface at all (jcode's real shape) — the adapter whose
  // spawn would refuse an oauth-bearer profile on any route.
  const API_KEY_ONLY: CatalogAdapterInput = {
    slug: "jcode",
    models: [{ id: "anthropic/claude-opus-4-8", provider: "anthropic" }],
    authDescriptor: { modelDerivedApiKey: true },
    routeSelection: "derived-from-model",
  }

  it("the known repro: opencode on a claude/anthropic route lists claude-team, never codex-openai/openai-oauth-bearer", () => {
    const opencode: CatalogAdapterInput = {
      slug: "opencode",
      models: [{ id: "anthropic/claude-sonnet-4-5", provider: "anthropic" }],
      authDescriptor: {
        modelDerivedApiKey: true,
        authSubscription: [
          { external: true, provider: "anthropic" },
          { external: true, provider: "openai" },
        ],
      },
      routeSelection: "derived-from-model",
    }
    const response = buildCatalogModels({
      adapters: [opencode],
      profiles: [codexOpenai, claudeSubs],
      query: { adapter: "opencode", runnableOnly: true },
    })
    const route = findRoute(response, "anthropic", "claude-sonnet-4-5", "anthropic")
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toEqual(["claude-team"])
    expect(route?.eligibleProfiles).not.toContain("codex-openai")
  })

  it("does NOT union a sibling adapter's subscription methods onto an api-key-only adapter's route", () => {
    // claude-code CAN present an anthropic oauth-bearer; jcode cannot. The
    // merged route row's methods union would offer the Claude subscription for
    // jcode, which jcode's spawn refuses. The adapter query must drop it.
    const withSubscription: CatalogAdapterInput = {
      slug: "claude-code",
      models: [{ id: "anthropic/claude-opus-4-8", provider: "anthropic" }],
      authDescriptor: { provider: "anthropic", authSubscription: { setEnv: "CLAUDE_CODE_OAUTH_TOKEN" } },
      routeSelection: "free",
    }
    const noAdapterQuery = buildCatalogModels({
      adapters: [API_KEY_ONLY, withSubscription],
      profiles: [claudeSubs, anthropicApiKey],
    })
    // Route-level (no adapter named): the union still offers the subscription.
    expect(
      findRoute(noAdapterQuery, "anthropic", "claude-opus-4-8", "anthropic")?.eligibleProfiles.sort(),
    ).toEqual(["claude-team", "work-anthropic-key"])

    const jcodeQuery = buildCatalogModels({
      adapters: [API_KEY_ONLY, withSubscription],
      profiles: [claudeSubs, anthropicApiKey],
      query: { adapter: "jcode", runnableOnly: true },
    })
    const route = findRoute(jcodeQuery, "anthropic", "claude-opus-4-8", "anthropic")
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toEqual(["work-anthropic-key"])
  })

  it("an adapter with NO auth descriptor yields no eligible profiles (the spawn layer refuses every profile for it)", () => {
    const noAuth: CatalogAdapterInput = {
      slug: "jcode",
      models: [{ id: "anthropic/claude-opus-4-8", provider: "anthropic" }],
    }
    const response = buildCatalogModels({
      adapters: [noAuth],
      profiles: [anthropicOauth, anthropicApiKey],
      query: { adapter: "jcode", runnableOnly: true },
    })
    expect(findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")).toBeUndefined()
  })

  it("drops codex-openai for an adapter with no openai subscription surface, even when a sibling adapter's row would offer it", () => {
    const apiKeyOnlyOpenai: CatalogAdapterInput = {
      slug: "jcode",
      models: [{ id: "openai/gpt-5.1", provider: "openai" }],
      authDescriptor: { modelDerivedApiKey: true },
      routeSelection: "derived-from-model",
    }
    const codex: CatalogAdapterInput = {
      slug: "codex",
      models: [{ id: "openai/gpt-5.1", provider: "openai" }],
      authDescriptor: { provider: "openai", authSubscription: { external: true } },
    }
    const response = buildCatalogModels({
      adapters: [apiKeyOnlyOpenai, codex],
      profiles: [codexOpenai, openaiApiKey],
      query: { adapter: "jcode", runnableOnly: true },
    })
    const route = findRoute(response, "openai", "gpt-5.1", "openai")
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toEqual(["personal-openai"])
    expect(route?.eligibleProfiles).not.toContain("codex-openai")
  })
})

describe("buildCatalogModels — first-party ↔ router-key collision (firstparty-eligibility bug)", () => {
  // Regression for the first-party-eligibility bug: OpenRouter keys
  // `anthropic/claude-sonnet-5` and `anthropic/claude-fable-5` with the SAME
  // dash spelling Anthropic's OWN first-party ids use (tagged
  // `provider:"openrouter"`), so `resolvePricing`/`getModelProvider` on the
  // `<vendor>/<product>` form resolve to the ROUTER and the direct anthropic
  // route dropped out of `serviceableModelRoutes` — the wallet gate then
  // rejected the genuine direct route and reported `runnable:false` /
  // `eligibleProfiles:[]` for these two, while `claude-opus-4-8` (OpenRouter
  // spells it `claude-opus-4.8`, dot — no collision) was spared. The fix
  // restores the direct vendor route whenever the BARE product is itself a
  // first-party model of that vendor.
  const firstPartyCollisionAdapter = (id: string): CatalogAdapterInput => ({
    slug: "claude-code",
    models: [{ id }],
    authDescriptor: {
      provider: "anthropic",
      authSubscription: { setEnv: "CLAUDE_CODE_OAUTH_TOKEN" },
    },
    routeSelection: "free",
  })

  for (const product of ["claude-sonnet-5", "claude-fable-5"]) {
    it(`${product} is runnable on the direct anthropic route with the uncurated sub/api-key profiles`, () => {
      const response = buildCatalogModels({
        adapters: [firstPartyCollisionAdapter(product)],
        profiles: [anthropicOauth, anthropicApiKey],
      })
      const direct = findRoute(response, "anthropic", product, "anthropic")
      expect(direct).toBeDefined()
      expect(direct?.runnable).toBe(true)
      expect(direct?.eligibleProfiles.sort()).toEqual(["jeremy-max", "work-anthropic-key"])
    })

    it(`${product} still exposes its router (@openrouter) route, unaffected by the fix`, () => {
      const openrouterKey: AuthProfile = {
        id: "openrouter-key",
        endpoint: "openrouter",
        method: "api-key",
        credentialRef: "ref-openrouter",
      }
      const response = buildCatalogModels({
        adapters: [firstPartyCollisionAdapter(product)],
        profiles: [openrouterKey],
      })
      const openrouter = findRoute(response, "anthropic", product, "openrouter")
      expect(openrouter?.runnable).toBe(true)
      expect(openrouter?.eligibleProfiles).toEqual(["openrouter-key"])
    })
  }

  it("regression guard: claude-opus-4-8 (no dash/dot collision) stays runnable on the direct anthropic route", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE],
      profiles: [anthropicOauth, anthropicApiKey],
    })
    const direct = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    expect(direct?.runnable).toBe(true)
    expect(direct?.eligibleProfiles.sort()).toEqual(["jeremy-max", "work-anthropic-key"])
  })

  // The OTHER half of the fix, and the coverage hole that let the substring bug
  // through: an openrouter-only sibling variant whose bare product only
  // SUBSTRING-matches a first-party pricing row (`gemini-2.5-flash-image` →
  // `gemini-2.5-flash`, provider google) must NOT be revived onto its vendor's
  // direct wallet. The pre-fix `resolvePricing` substring fallback flipped this
  // route runnable:true under a google api-key; `resolvePricingExact` keeps the
  // direct google route runnable:false — google's own SDK cannot bill it.
  it("an openrouter-only sibling variant (google/gemini-2.5-flash-image) stays NOT runnable on the direct google route", () => {
    const googleCli: CatalogAdapterInput = {
      slug: "google-agent",
      models: [{ id: "google/gemini-2.5-flash-image" }],
      authDescriptor: { provider: "google" },
    }
    const googleApiKey: AuthProfile = {
      id: "my-google",
      endpoint: "google",
      method: "api-key",
      credentialRef: "ref-google",
    }
    const response = buildCatalogModels({
      adapters: [googleCli],
      profiles: [googleApiKey],
    })
    const direct = findRoute(response, "google", "gemini-2.5-flash-image", "google")
    // The direct google route row exists (google curated it) but is unbillable.
    expect(direct).toBeDefined()
    expect(direct?.runnable).toBe(false)
    expect(direct?.eligibleProfiles).toEqual([])
  })
})

describe("buildCatalogModels — curated @llm-endpoint proxy route (PR-5)", async () => {
  // The built-in `llm-endpoint` custom route must be registered for a curated
  // `<vendor>/<product>@llm-endpoint` row to carry a baseUrl to spawn against.
  // `registerBuiltinRoutes` writes it into the (module-global, idempotent)
  // custom-route map — the same call `createGateway` makes at daemon boot.
  await registerBuiltinRoutes({ llmEndpoint: true })

  // claude-code curates a native id, an @openrouter id, and an @llm-endpoint id
  // — mirroring the real adapter allowlist, so the same fixture proves the new
  // llm-endpoint row is runnable AND the existing direct/@openrouter rows are
  // untouched by it.
  const CLAUDE_CODE_LLM: CatalogAdapterInput = {
    slug: "claude-code",
    models: [
      { id: "claude-opus-4-8" },
      { id: "z-ai/glm-5.2@openrouter" },
      { id: "moonshot/kimi-k2.7-code@llm-endpoint" },
    ],
    authDescriptor: {
      provider: "anthropic",
      authSubscription: { setEnv: "CLAUDE_CODE_OAUTH_TOKEN" },
    },
  }

  // The CRUX (STEP 0b): a gateway route bills its OWN route id, so an
  // llm-endpoint profile must carry `endpoint: "llm-endpoint"` + `method:
  // "api-key"` — NOT the underlying model's vendor (`moonshot`).
  const llmEndpointKey: AuthProfile = {
    id: "llm-endpoint-key",
    endpoint: "llm-endpoint",
    method: "api-key",
    credentialRef: "ref-llm-endpoint",
  }
  const openrouterKey: AuthProfile = {
    id: "personal-openrouter",
    endpoint: "openrouter",
    method: "api-key",
    credentialRef: "ref-or",
  }

  it("runnable:true given an enabled api-key profile whose endpoint is `llm-endpoint`", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE_LLM],
      profiles: [llmEndpointKey],
    })
    const route = findRoute(response, "moonshot", "kimi-k2.7-code", "llm-endpoint")
    expect(route).toBeDefined()
    expect(route?.runnable).toBe(true)
    expect(route?.baseUrl).toBe("http://localhost:18090")
    expect(route?.eligibleProfiles).toEqual(["llm-endpoint-key"])
  })

  it("runnable:false without an llm-endpoint api-key profile (anthropic/openrouter don't bill it)", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE_LLM],
      profiles: [anthropicOauth, openrouterKey],
    })
    const route = findRoute(response, "moonshot", "kimi-k2.7-code", "llm-endpoint")
    expect(route).toBeDefined()
    expect(route?.runnable).toBe(false)
    expect(route?.eligibleProfiles).toEqual([])
  })

  it("a gateway route never accepts an oauth-bearer profile, even at the right endpoint", () => {
    const llmEndpointOauth: AuthProfile = {
      id: "llm-endpoint-oauth",
      endpoint: "llm-endpoint",
      method: "oauth-bearer",
      credentialRef: "ref-oauth",
    }
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE_LLM],
      profiles: [llmEndpointOauth],
    })
    const route = findRoute(response, "moonshot", "kimi-k2.7-code", "llm-endpoint")
    expect(route?.runnable).toBe(false)
  })

  it("a disabled llm-endpoint profile drops the row to non-runnable (WS2)", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE_LLM],
      profiles: [{ ...llmEndpointKey, disabled: true }],
    })
    const route = findRoute(response, "moonshot", "kimi-k2.7-code", "llm-endpoint")
    expect(route?.runnable).toBe(false)
  })

  it("leaves the direct and @openrouter rows unchanged by the llm-endpoint wiring", () => {
    const response = buildCatalogModels({
      adapters: [CLAUDE_CODE_LLM],
      profiles: [anthropicOauth, openrouterKey, llmEndpointKey],
    })
    // Direct anthropic route: still runnable via the Claude subscription.
    const direct = findRoute(response, "anthropic", "claude-opus-4-8", "anthropic")
    expect(direct?.runnable).toBe(true)
    expect(direct?.eligibleProfiles).toEqual(["jeremy-max"])
    // @openrouter route: still runnable via the openrouter api-key, and never
    // eligible for the llm-endpoint profile.
    const openrouter = findRoute(response, "z-ai", "glm-5.2", "openrouter")
    expect(openrouter?.runnable).toBe(true)
    expect(openrouter?.eligibleProfiles).toEqual(["personal-openrouter"])
  })
})

describe("buildCatalogModels — xAI native + Anthropic-compatible routes", async () => {
  // xai-anthropic is a built-in custom route; ensure it is registered the same
  // way createGateway does at daemon boot.
  await registerBuiltinRoutes({ llmEndpoint: true })

  const xaiApiKey: AuthProfile = {
    id: "personal-xai",
    endpoint: "xai",
    method: "api-key",
    credentialRef: "ref-xai",
  }
  const xaiAnthropicApiKey: AuthProfile = {
    id: "personal-xai-anthropic",
    endpoint: "xai-anthropic",
    method: "api-key",
    credentialRef: "ref-xai-anthropic",
  }

  it("surfaces every xAI-priced model on the native `xai` direct route", () => {
    const response = buildCatalogModels({ adapters: [], profiles: [] })
    const route = findRoute(response, "xai", "grok-4.5", "xai")
    expect(route).toBeDefined()
    expect(route?.ref).toBe("xai/grok-4.5")
    expect(route?.curated).toBe(false)
    expect(route?.pricing).toEqual({
      inPer1M: 2.0,
      outPer1M: 6.0,
      cacheReadMultiplier: 0.15,
    })
  })

  it("surfaces every xAI-priced model on the `xai-anthropic` compatibility route", () => {
    const response = buildCatalogModels({ adapters: [], profiles: [] })
    const route = findRoute(response, "xai", "grok-4.5", "xai-anthropic")
    expect(route).toBeDefined()
    expect(route?.ref).toBe("xai/grok-4.5@xai-anthropic")
    expect(route?.curated).toBe(false)
    expect(route?.baseUrl).toBe("https://api.x.ai")
    expect(route?.pricing).toEqual({
      inPer1M: 2.0,
      outPer1M: 6.0,
      cacheReadMultiplier: 0.15,
    })
  })

  it("makes the native `xai` route runnable with an `xai` api-key profile", () => {
    const response = buildCatalogModels({ adapters: [], profiles: [xaiApiKey] })
    const route = findRoute(response, "xai", "grok-4.5", "xai")
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toEqual(["personal-xai"])
  })

  it("makes the `xai-anthropic` route runnable with an `xai-anthropic` api-key profile", () => {
    const response = buildCatalogModels({ adapters: [], profiles: [xaiAnthropicApiKey] })
    const route = findRoute(response, "xai", "grok-4.5", "xai-anthropic")
    expect(route?.runnable).toBe(true)
    expect(route?.eligibleProfiles).toEqual(["personal-xai-anthropic"])
  })

  it("does not cross-eligible `xai` and `xai-anthropic` profiles", () => {
    const response = buildCatalogModels({
      adapters: [],
      profiles: [xaiApiKey, xaiAnthropicApiKey],
    })
    expect(findRoute(response, "xai", "grok-4.5", "xai")?.eligibleProfiles).toEqual([
      "personal-xai",
    ])
    expect(findRoute(response, "xai", "grok-4.5", "xai-anthropic")?.eligibleProfiles).toEqual([
      "personal-xai-anthropic",
    ])
  })

  it("attaches `xai-anthropic` rows to free adapters", () => {
    const free: CatalogAdapterInput = {
      slug: "claude-code",
      models: [{ id: "anthropic/claude-opus-4-8" }],
      authDescriptor: { provider: "anthropic", authSubscription: { setEnv: "x" } },
      routeSelection: "free",
    }
    const response = buildCatalogModels({ adapters: [free], profiles: [] })
    const route = findRoute(response, "xai", "grok-4.5", "xai-anthropic")
    expect(route?.adapters).toEqual(["claude-code"])
  })

  it("does not attach `xai-anthropic` rows to fixed or derived-from-model adapters", () => {
    const fixed: CatalogAdapterInput = {
      slug: "codex",
      models: [{ id: "gpt-5-codex" }],
      authDescriptor: { provider: "openai" },
    }
    const derived: CatalogAdapterInput = {
      slug: "hermes",
      models: [{ id: "anthropic/claude-opus-4-8" }],
      authDescriptor: { provider: "anthropic" },
      routeSelection: "derived-from-model",
    }
    const response = buildCatalogModels({ adapters: [fixed, derived], profiles: [] })
    const route = findRoute(response, "xai", "grok-4.5", "xai-anthropic")
    expect(route).toBeDefined()
    expect(route?.adapters).toEqual([])
  })
})

describe("resolveEffectiveRoute", () => {
  it("returns the model's explicit @route over a stale route.gateway", () => {
    expect(resolveEffectiveRoute("z-ai/glm-5.2@openrouter", "requesty")).toBe("openrouter")
  })

  it("returns route.gateway for a parseable model with no explicit @route", () => {
    expect(resolveEffectiveRoute("anthropic/claude-sonnet-5", "openrouter")).toBe("openrouter")
  })

  it("returns the vendor-implied route when no route.gateway is set", () => {
    expect(resolveEffectiveRoute("anthropic/claude-sonnet-5", undefined)).toBe("anthropic")
  })

  it("normalizes a router-prefixed id (`openrouter/vendor/product`) to its explicit route", () => {
    expect(resolveEffectiveRoute("openrouter/anthropic/claude-sonnet-5", undefined)).toBe("openrouter")
  })

  it("returns route.gateway for a bare/unparseable model", () => {
    expect(resolveEffectiveRoute("claude-opus-4-8", "anthropic")).toBe("anthropic")
  })

  it("returns undefined when neither model nor route.gateway is known", () => {
    expect(resolveEffectiveRoute(undefined, undefined)).toBeUndefined()
  })
})

describe("modelWithRoute", () => {
  it("rewrites the @route suffix on a parseable model", () => {
    expect(modelWithRoute("z-ai/glm-5.2@openrouter", "requesty")).toBe("z-ai/glm-5.2@requesty")
  })

  it("adds an @route suffix when the model had none", () => {
    expect(modelWithRoute("anthropic/claude-sonnet-5", "openrouter")).toBe(
      "anthropic/claude-sonnet-5@openrouter",
    )
  })

  it("omits the suffix when the new route equals the vendor (direct route)", () => {
    expect(modelWithRoute("anthropic/claude-sonnet-5@openrouter", "anthropic")).toBe(
      "anthropic/claude-sonnet-5",
    )
  })

  it("preserves a :pin when rewriting the route", () => {
    expect(modelWithRoute("anthropic/claude-sonnet-5:pin@openrouter", "requesty")).toBe(
      "anthropic/claude-sonnet-5:pin@requesty",
    )
  })

  it("returns bare ids unchanged", () => {
    expect(modelWithRoute("claude-opus-4-8", "anthropic")).toBe("claude-opus-4-8")
  })
})

describe("reconcileModelRoute", () => {
  it("route-only override rewrites a parseable model to match", () => {
    expect(
      reconcileModelRoute({
        prevModel: "z-ai/glm-5.2@openrouter",
        prevRoute: { gateway: "openrouter" },
        route: { gateway: "requesty" },
      }),
    ).toEqual({
      model: "z-ai/glm-5.2@requesty",
      route: { gateway: "requesty" },
    })
  })

  it("model-only override synthesizes a route when it conflicts", () => {
    expect(
      reconcileModelRoute({
        prevModel: "anthropic/claude-sonnet-5",
        prevRoute: { gateway: "openrouter" },
        model: "anthropic/claude-sonnet-5",
      }),
    ).toEqual({
      model: "anthropic/claude-sonnet-5",
      route: { gateway: "anthropic" },
    })
  })

  it("model-only override with explicit @route synthesizes the matching route", () => {
    expect(
      reconcileModelRoute({
        prevModel: "z-ai/glm-5.2@requesty",
        prevRoute: { gateway: "requesty" },
        model: "z-ai/glm-5.2@openrouter",
      }),
    ).toEqual({
      model: "z-ai/glm-5.2@openrouter",
      route: { gateway: "openrouter" },
    })
  })

  it("model-only override with explicit @route synthesizes route even without a prevRoute", () => {
    expect(
      reconcileModelRoute({
        model: "z-ai/glm-5.2@openrouter",
      }),
    ).toEqual({
      model: "z-ai/glm-5.2@openrouter",
      route: { gateway: "openrouter" },
    })
  })

  it("model-only override with a vendor-implied route does NOT invent a route when there is no prevRoute", () => {
    expect(
      reconcileModelRoute({
        model: "anthropic/claude-sonnet-5",
      }),
    ).toEqual({
      model: "anthropic/claude-sonnet-5",
      route: undefined,
    })
  })

  it("throws when both overrides contradict each other", () => {
    expect(() =>
      reconcileModelRoute({
        prevModel: "z-ai/glm-5.2@openrouter",
        prevRoute: { gateway: "openrouter" },
        model: "z-ai/glm-5.2@openrouter",
        route: { gateway: "requesty" },
      }),
    ).toThrow(/pins route "openrouter" but route override is "requesty"/)
  })

  it("allows non-contradicting both overrides", () => {
    expect(
      reconcileModelRoute({
        prevModel: "z-ai/glm-5.2@openrouter",
        prevRoute: { gateway: "openrouter" },
        model: "z-ai/glm-5.2@openrouter",
        route: { gateway: "openrouter" },
      }),
    ).toEqual({
      model: "z-ai/glm-5.2@openrouter",
      route: { gateway: "openrouter" },
    })
  })

  it("returns prev values when no overrides are given", () => {
    expect(
      reconcileModelRoute({
        prevModel: "anthropic/claude-sonnet-5",
        prevRoute: { gateway: "anthropic" },
      }),
    ).toEqual({
      model: "anthropic/claude-sonnet-5",
      route: { gateway: "anthropic" },
    })
  })

  it("carries prevRoute forward when model has no explicit route and does not conflict", () => {
    expect(
      reconcileModelRoute({
        prevModel: "anthropic/claude-sonnet-5",
        prevRoute: { gateway: "anthropic" },
        model: "anthropic/claude-sonnet-5",
      }),
    ).toEqual({
      model: "anthropic/claude-sonnet-5",
      route: { gateway: "anthropic" },
    })
  })
})

// A harness whose CLI owns its login (copilot-cli): `authSubscription.external`,
// no provider, no model-derived key. Used to answer "Checking harness…" / an
// empty model picker: with no billing profile every row was runnable:false, so
// `runnableOnly` (the chat picker's read) dropped all of them.
describe("buildCatalogModels — harness that authenticates itself (own CLI login)", () => {
  const COPILOT: CatalogAdapterInput = {
    slug: "copilot-cli",
    models: [{ id: "mai-code-2" }, { id: "mai-code-2-flash" }, { id: "claude-sonnet-5.5" }],
    authDescriptor: { authSubscription: { external: true } },
  }
  const rowsOf = (res: ReturnType<typeof buildCatalogModels>) =>
    res.vendors.flatMap(v => v.products.flatMap(p => p.routes.map(r => ({ product: p.product, ...r }))))

  it("is runnable with no auth profile when the caller names that harness, and keeps runnableOnly rows", () => {
    const res = buildCatalogModels({
      adapters: [COPILOT],
      profiles: [],
      query: { adapter: "copilot-cli", runnableOnly: true },
    })
    const products = rowsOf(res).map(r => r.product)
    expect(products).toEqual(expect.arrayContaining(["mai-code-2", "mai-code-2-flash", "claude-sonnet-5.5"]))
    for (const row of rowsOf(res)) {
      expect(row.runnable).toBe(true)
      expect(row.eligibleProfiles).toEqual([])
    }
  })

  it("does not make a sibling's route look runnable in a global (no harness named) listing", () => {
    const res = buildCatalogModels({ adapters: [COPILOT], profiles: [], query: { runnableOnly: true } })
    expect(rowsOf(res)).toEqual([])
  })

  it("does not apply to a provider-scoped external login (codex-style still needs a profile)", () => {
    const CODEX_LIKE: CatalogAdapterInput = {
      slug: "codex",
      models: [{ id: "gpt-5.6-sol" }],
      authDescriptor: { provider: "openai", authSubscription: { external: true } },
    }
    const res = buildCatalogModels({
      adapters: [CODEX_LIKE],
      profiles: [],
      query: { adapter: "codex", runnableOnly: true },
    })
    expect(rowsOf(res)).toEqual([])
  })

  it("still hides a harness with no auth descriptor at all", () => {
    const res = buildCatalogModels({
      adapters: [{ slug: "bare", models: [{ id: "mai-code-2" }] }],
      profiles: [],
      query: { adapter: "bare", runnableOnly: true },
    })
    expect(rowsOf(res)).toEqual([])
  })

  it("does not treat a gateway-bearer adapter as an own-CLI login", () => {
    const GATEWAY_AUTH: CatalogAdapterInput = {
      slug: "gateway-bearer",
      models: [{ id: "mai-code-2" }],
      authDescriptor: {
        authSubscription: { external: true },
        gatewayAuth: { setEnv: "GATEWAY_TOKEN" },
      },
    }
    const res = buildCatalogModels({
      adapters: [GATEWAY_AUTH],
      profiles: [],
      query: { adapter: "gateway-bearer", runnableOnly: true },
    })
    expect(rowsOf(res)).toEqual([])
  })

  it("does not treat a model-derived-api-key adapter as an own-CLI login", () => {
    const DERIVED: CatalogAdapterInput = {
      slug: "derived-key",
      models: [{ id: "mai-code-2" }],
      authDescriptor: {
        authSubscription: { external: true },
        modelDerivedApiKey: true,
      },
    }
    const res = buildCatalogModels({
      adapters: [DERIVED],
      profiles: [],
      query: { adapter: "derived-key", runnableOnly: true },
    })
    expect(rowsOf(res)).toEqual([])
  })

  it("is runnable when EVERY surface of an array authSubscription is external", () => {
    const MULTI_EXTERNAL: CatalogAdapterInput = {
      slug: "multi-external",
      models: [{ id: "mai-code-2" }],
      authDescriptor: {
        authSubscription: [{ external: true }, { external: true }],
      },
    }
    const res = buildCatalogModels({
      adapters: [MULTI_EXTERNAL],
      profiles: [],
      query: { adapter: "multi-external", runnableOnly: true },
    })
    const rows = rowsOf(res)
    expect(rows.map(r => r.product)).toContain("mai-code-2")
    for (const row of rows) {
      expect(row.runnable).toBe(true)
      expect(row.eligibleProfiles).toEqual([])
    }
  })

  it("is NOT runnable when an array authSubscription mixes an external and a provider surface", () => {
    const MIXED: CatalogAdapterInput = {
      slug: "mixed-surfaces",
      models: [{ id: "mai-code-2" }],
      authDescriptor: {
        authSubscription: [{ external: true }, { setEnv: "PROVIDER_TOKEN" }],
      },
    }
    const res = buildCatalogModels({
      adapters: [MIXED],
      profiles: [],
      query: { adapter: "mixed-surfaces", runnableOnly: true },
    })
    expect(rowsOf(res)).toEqual([])
  })

  it("pins that widened/compat rows keep keying on the route, not on their attached free adapter", async () => {
    // Widened rows are attached to every `routeSelection: "free"` adapter
    // (`widenedContributions` / `compatibilityContributions`). Those attachments
    // must NOT by themselves make a row runnable through the harness login:
    // the only `free` adapters today are provider-scoped (claude-code,
    // claude-sdk), so `usesOwnCliLogin()` is false for them and their widened
    // routes stay unrunnable with no profile. This fails the day a `free`
    // adapter also declares an own-CLI login: its login cannot reach a gateway
    // route the curated row never declared.
    await registerBuiltinRoutes({ llmEndpoint: true })
    const freeSdk: CatalogAdapterInput = {
      slug: "claude-sdk",
      models: [{ id: "deepseek/deepseek-v4-pro", provider: "deepseek" }],
      authDescriptor: {
        provider: "anthropic",
        authSubscription: { setEnv: "ANTHROPIC_AUTH_TOKEN" },
      },
      routeSelection: "free",
    }
    const res = buildCatalogModels({
      adapters: [freeSdk],
      profiles: [],
      query: { adapter: "claude-sdk" },
    })
    const widened = findRoute(res, "deepseek", "deepseek-v4-pro", "openrouter")
    expect(widened?.adapters).toEqual(["claude-sdk"])
    expect(widened?.curated).toBe(false)
    expect(widened?.runnable).toBe(false)
  })
})

describe("buildCatalogModels — OpenCode's free models need no credential", () => {
  const models = [
    { id: "opencode/big-pickle", provider: "opencode" },
    { id: "opencode/claude-fable-5", provider: "opencode" },
  ]
  const authDescriptor = { modelDerivedApiKey: true }
  const runnable = (slug: string, adapter?: string) =>
    buildCatalogModels({
      adapters: [{ slug, models, authDescriptor }],
      profiles: [],
      query: { ...(adapter ? { adapter } : {}), runnableOnly: true },
    }).vendors.flatMap(v => v.products.flatMap(p => p.routes.map(r => ({ product: p.product, ...r }))))

  it("a free model is runnable with no profile, a paid one is not", () => {
    const rows = runnable("opencode", "opencode")
    expect(rows.map(r => r.product)).toEqual(["big-pickle"])
    expect(rows[0]?.eligibleProfiles).toEqual([])
  })

  it("does not extend to another harness on the same endpoint", () => {
    expect(runnable("other-harness", "other-harness")).toEqual([])
  })

  it("does not make the row runnable in a listing that names no harness", () => {
    expect(runnable("opencode")).toEqual([])
  })
})

describe("buildCatalogModels — per-hosting-provider rows are opt-in (query.providers)", () => {
  it("omits them from the default payload", () => {
    const route = findRoute(
      buildCatalogModels({ adapters: [MASTRA_AGENT], profiles: [] }),
      "z-ai",
      "glm-5.2",
      "openrouter",
    )
    expect(route).toBeDefined()
    expect(route?.endpoints).toBeUndefined()
    expect(route?.endpointsAsOf).toBeUndefined()
  })

  it("returns each host's own price and the date the panel changed", () => {
    const route = findRoute(
      buildCatalogModels({
        adapters: [MASTRA_AGENT],
        profiles: [],
        query: { providers: true },
      }),
      "z-ai",
      "glm-5.2",
      "openrouter",
    )
    expect(route?.endpoints?.length).toBeGreaterThan(0)
    for (const endpoint of route?.endpoints ?? []) {
      expect(typeof endpoint.provider).toBe("string")
      expect(endpoint.inPer1M).toBeGreaterThanOrEqual(0)
      expect(endpoint.outPer1M).toBeGreaterThanOrEqual(0)
      expect(typeof endpoint.available).toBe("boolean")
    }
    // `endpointsAsOf` rides with the rows: an ISO date from the generator's
    // `fetched-at` ledger, or null when that source publishes none. Never the
    // emptied-out `undefined` that would read as "no field" to a consumer.
    expect(route?.endpointsAsOf === null || typeof route?.endpointsAsOf === "string").toBe(true)
  })

  it("leaves a route whose source publishes no per-host panel without the fields", () => {
    const route = findRoute(
      buildCatalogModels({
        adapters: [MASTRA_AGENT],
        profiles: [],
        query: { providers: true },
      }),
      "openai",
      "gpt-5",
      "openai",
    )
    expect(route).toBeDefined()
    expect(route?.endpoints).toBeUndefined()
  })
})
