/**
 * Route-identity parser, formatter, and resolver tests.
 *
 * Coverage:
 *   - parser/formatting, valid and invalid inputs
 *   - implicit route (route = vendor) vs explicit route
 *   - direct vendor route vs OpenRouter route disambiguation
 *   - custom route config validation and resolution
 *   - legacy bare-id compatibility
 *   - ambiguity diagnostics
 *   - :pin grammar (variant vs inferenceProvider) and the legacy route: prefix
 *   - tryParseModelRef (never-throw)
 *   - HuggingFace route resolution (pinned provider vs cheapest-live pricing)
 *   - OpenCode Go / Zen route resolution (`<provider>/<bare-id>` keys, whose
 *     route IS the leading segment) and the no-spread pricing guard
 */

import { describe, it, expect, beforeEach, beforeAll, afterAll } from "vitest"
import {
  parseModelRef,
  tryParseModelRef,
  formatModelRef,
  stripRouteSuffix,
  stripAnthropicNativeVendor,
  isModelRefString,
  InvalidModelRefError,
  resolveLlmModelRoute,
  registerCustomRoute,
  clearCustomRoutes,
  diagnoseModelRef,
  listRouterLlmRoutes,
  resolveRoutePricingRow,
  OPENROUTER_VARIANTS,
  type ModelRef,
  type CustomRouteConfig,
} from "../index.js"
import {
  HUGGINGFACE_ROUTES,
  type HuggingFaceRoute,
} from "../../llm/huggingface-routes.generated.js"
import { resolveAlias, resolvePricingExact } from "../../llm/catalog.js"
import { LlmPricingEndpointSchema } from "../../schema/llm.js"
import { REQUESTY_ROUTES } from "../../llm/requesty-routes.generated.js"
import { OPENROUTER_ROUTES } from "../../llm/openrouter-routes.generated.js"
import { OPENCODE_GO_ROUTES } from "../../llm/opencode-go-routes.generated.js"
import { OPENCODE_ZEN_ROUTES } from "../../llm/opencode-zen-routes.generated.js"
import { ANTHROPIC_GENERATED_PRICING } from "../../llm/anthropic-pricing.generated.js"
import { OPENAI_GENERATED_PRICING } from "../../llm/openai-pricing.generated.js"
import { MOONSHOT_GENERATED_PRICING } from "../../llm/moonshot-pricing.generated.js"

// ── data-independent subjects ──────────────────────────────────────────────
// The generated tables are rewritten by every catalog sync, so the resolver
// tests below never name a specific model: they pick subjects from the tables
// as they are and assert the resolver's behaviour on the row picked.
const firstWhere = <T,>(items: T[], pred: (item: T) => boolean, what: string): T => {
  const found = items.find(pred)
  if (found === undefined) throw new Error(`no ${what} in the synced tables`)
  return found
}
/** A bare OpenAI product with a direct row AND OpenRouter + Requesty rows. */
const OAI = firstWhere(
  Object.keys(OPENAI_GENERATED_PRICING).filter(id => !id.includes(":") && !id.includes("/")),
  id => `openai/${id}` in OPENROUTER_ROUTES && `openai/${id}` in REQUESTY_ROUTES && resolveLlmModelRoute(`openai/${id}`) !== undefined,
  "OpenAI product routed by OpenRouter and Requesty"
)
/** A bare Anthropic product that Zen also serves. */
const CLAUDE = firstWhere(
  Object.keys(ANTHROPIC_GENERATED_PRICING).filter(id => !id.includes(".")),
  id => `opencode/${id}` in OPENCODE_ZEN_ROUTES && resolveLlmModelRoute(id) !== undefined,
  "Anthropic product served by Zen"
)
const GO_ID = Object.keys(OPENCODE_GO_ROUTES)[0]!
const ZEN_ID = Object.keys(OPENCODE_ZEN_ROUTES)[0]!

describe("parseModelRef", () => {
  it("parses vendor/product with implicit route = vendor", () => {
    const ref = parseModelRef("openai/gpt-4o")
    expect(ref).toEqual({
      raw: "openai/gpt-4o",
      vendor: "openai",
      product: "gpt-4o",
      route: "openai",
    })
  })

  it("parses vendor/product@route with explicit route", () => {
    const ref = parseModelRef("openai/gpt-4o@openrouter")
    expect(ref).toEqual({
      raw: "openai/gpt-4o@openrouter",
      vendor: "openai",
      product: "gpt-4o",
      route: "openrouter",
    })
  })

  it("parses custom proxy route", () => {
    const ref = parseModelRef("openai/gpt-4o@acme-proxy")
    expect(ref.route).toBe("acme-proxy")
  })

  it("trims whitespace", () => {
    const ref = parseModelRef("  openai/gpt-4o@openrouter  ")
    expect(ref.vendor).toBe("openai")
    expect(ref.product).toBe("gpt-4o")
    expect(ref.route).toBe("openrouter")
  })

  it("accepts dots, underscores, and hyphens in segments", () => {
    expect(() => parseModelRef("anthropic/claude-sonnet-4.5")).not.toThrow()
    expect(() => parseModelRef("meta-llama/llama-3.1-8b")).not.toThrow()
    expect(() => parseModelRef("openai/gpt-4o@some_route")).not.toThrow()
  })

  it("rejects empty input", () => {
    expect(() => parseModelRef("")).toThrow(InvalidModelRefError)
  })

  it("rejects unscoped xx@yy form", () => {
    expect(() => parseModelRef("gpt-4o@openrouter")).toThrow(InvalidModelRefError)
    expect(() => parseModelRef("gpt-4o@openrouter")).toThrow(
      /unscoped @ route is not allowed/
    )
  })

  it("rejects missing vendor or product", () => {
    expect(() => parseModelRef("/gpt-4o")).toThrow(InvalidModelRefError)
    expect(() => parseModelRef("openai/")).toThrow(InvalidModelRefError)
    expect(() => parseModelRef("gpt-4o")).toThrow(InvalidModelRefError)
  })

  it("rejects segments containing /", () => {
    expect(() => parseModelRef("openai/gpt/4o")).toThrow(InvalidModelRefError)
  })
})

describe("parseModelRef — :pin grammar", () => {
  it("classifies a closed-list suffix as variant on the implicit route", () => {
    const ref = parseModelRef("deepseek/deepseek-chat:free")
    expect(ref.vendor).toBe("deepseek")
    expect(ref.product).toBe("deepseek-chat")
    expect(ref.route).toBe("deepseek")
    expect(ref.variant).toBe("free")
    expect(ref.inferenceProvider).toBeUndefined()
  })

  it("classifies every OPENROUTER_VARIANTS entry as variant on @openrouter", () => {
    for (const variant of OPENROUTER_VARIANTS) {
      const ref = parseModelRef(`deepseek/deepseek-chat:${variant}@openrouter`)
      expect(ref.variant).toBe(variant)
      expect(ref.inferenceProvider).toBeUndefined()
    }
  })

  it("classifies a non-variant suffix as inferenceProvider on @openrouter", () => {
    const ref = parseModelRef("openai/gpt-4o:azure@openrouter")
    expect(ref.inferenceProvider).toBe("azure")
    expect(ref.variant).toBeUndefined()
  })

  it("classifies any suffix as inferenceProvider on a non-openrouter route (huggingface)", () => {
    const ref = parseModelRef("meta-llama/Llama-3.1-8B:cerebras@huggingface")
    expect(ref.route).toBe("huggingface")
    expect(ref.inferenceProvider).toBe("cerebras")
    expect(ref.variant).toBeUndefined()
  })

  it("classifies a variant-named suffix as inferenceProvider on a non-openrouter route", () => {
    // "free" is only a variant in OpenRouter's context — on huggingface it's
    // just an (unusual) provider pin.
    const ref = parseModelRef("meta-llama/Llama-3.1-8B:free@huggingface")
    expect(ref.inferenceProvider).toBe("free")
    expect(ref.variant).toBeUndefined()
  })

  it("rejects an empty pin", () => {
    expect(() => parseModelRef("openai/gpt-4o:")).toThrow(InvalidModelRefError)
  })
})

describe("parseModelRef — legacy route: prefix", () => {
  it("parses the legacy prefix form to the same vendor/product/route as @route", () => {
    const prefixed = parseModelRef("openrouter:anthropic/claude-sonnet-4.5")
    const suffixed = parseModelRef("anthropic/claude-sonnet-4.5@openrouter")
    expect({ ...prefixed, raw: undefined }).toEqual({ ...suffixed, raw: undefined })
    expect(prefixed.route).toBe("openrouter")
  })

  it("combines prefix and pin", () => {
    const ref = parseModelRef("openrouter:deepseek/deepseek-chat:free")
    expect(ref.route).toBe("openrouter")
    expect(ref.variant).toBe("free")
  })

  it("@route wins over the legacy prefix on conflict", () => {
    const ref = parseModelRef("openrouter:openai/gpt-4o@requesty")
    expect(ref.route).toBe("requesty")
  })

  it("does not treat an unknown prefix as a route (colon stays embedded, segment invalid)", () => {
    expect(() => parseModelRef("totallyunknown:openai/gpt-4o")).toThrow(
      InvalidModelRefError
    )
  })

  it("formatModelRef always emits the canonical suffix form, never the prefix", () => {
    const ref = parseModelRef("openrouter:anthropic/claude-sonnet-4.5")
    expect(formatModelRef(ref)).toBe("anthropic/claude-sonnet-4.5@openrouter")
  })
})

describe("tryParseModelRef", () => {
  it("returns the same ModelRef as parseModelRef for valid input", () => {
    expect(tryParseModelRef("openai/gpt-4o@openrouter")).toEqual(
      parseModelRef("openai/gpt-4o@openrouter")
    )
  })

  it("returns undefined instead of throwing for invalid input", () => {
    expect(tryParseModelRef("gpt-4o")).toBeUndefined()
    expect(tryParseModelRef("")).toBeUndefined()
    expect(tryParseModelRef("gpt-4o@openrouter")).toBeUndefined()
  })
})

describe("formatModelRef", () => {
  it("omits route suffix for implicit direct route", () => {
    const ref: ModelRef = {
      raw: "openai/gpt-4o",
      vendor: "openai",
      product: "gpt-4o",
      route: "openai",
    }
    expect(formatModelRef(ref)).toBe("openai/gpt-4o")
  })

  it("includes route suffix for explicit route", () => {
    const ref: ModelRef = {
      raw: "openai/gpt-4o@openrouter",
      vendor: "openai",
      product: "gpt-4o",
      route: "openrouter",
    }
    expect(formatModelRef(ref)).toBe("openai/gpt-4o@openrouter")
  })

  it("includes the pin between product and route", () => {
    const ref: ModelRef = {
      raw: "deepseek/deepseek-chat:free@openrouter",
      vendor: "deepseek",
      product: "deepseek-chat",
      route: "openrouter",
      variant: "free",
    }
    expect(formatModelRef(ref)).toBe("deepseek/deepseek-chat:free@openrouter")
  })

  it("includes an inferenceProvider pin with no route suffix when route === vendor", () => {
    const ref: ModelRef = {
      raw: "meta-llama/Llama-3.1-8B:cerebras",
      vendor: "meta-llama",
      product: "Llama-3.1-8B",
      route: "meta-llama",
      inferenceProvider: "cerebras",
    }
    expect(formatModelRef(ref)).toBe("meta-llama/Llama-3.1-8B:cerebras")
  })

  it("round-trips through parseModelRef (idempotent)", () => {
    const original = "meta-llama/Llama-3.1-8B:cerebras@huggingface"
    const ref = parseModelRef(original)
    expect(formatModelRef(ref)).toBe(original)
    expect(parseModelRef(formatModelRef(ref))).toEqual(ref)
  })
})

describe("stripRouteSuffix", () => {
  it("strips the gateway @route suffix from a canonical ref (OpenRouter form)", () => {
    expect(stripRouteSuffix("z-ai/glm-5.2@openrouter")).toBe("z-ai/glm-5.2")
  })

  it("strips @requesty while keeping vendor/product", () => {
    expect(stripRouteSuffix("sference/glm-5.2@requesty")).toBe("sference/glm-5.2")
  })

  it("keeps the pin (variant) but drops the route", () => {
    expect(stripRouteSuffix("deepseek/deepseek-chat:free@openrouter")).toBe(
      "deepseek/deepseek-chat:free",
    )
  })

  it("keeps an inferenceProvider pin but drops the route", () => {
    expect(stripRouteSuffix("meta-llama/Llama-3.1-8B:cerebras@huggingface")).toBe(
      "meta-llama/Llama-3.1-8B:cerebras",
    )
  })

  it("strips a trailing @route from a vendor-less proxy alias the strict grammar rejects", () => {
    // `glm-5.2@llm-endpoint` has no vendor slash → parseModelRef rejects it;
    // the naive-but-safe last-`@` fallback still bares it (the SEGMENT grammar
    // forbids `@` anywhere but the route separator).
    expect(stripRouteSuffix("glm-5.2@llm-endpoint")).toBe("glm-5.2")
  })

  it("leaves a bare native model id unchanged (no route)", () => {
    expect(stripRouteSuffix("claude-opus-4-8")).toBe("claude-opus-4-8")
  })

  it("leaves a direct vendor/product route unchanged (route === vendor)", () => {
    expect(stripRouteSuffix("openai/gpt-4o")).toBe("openai/gpt-4o")
  })

  it("is idempotent — a stripped id re-strips to itself", () => {
    const bare = stripRouteSuffix("z-ai/glm-5.2@openrouter")
    expect(stripRouteSuffix(bare)).toBe(bare)
  })
})

describe("stripAnthropicNativeVendor", () => {
  it("keeps a [1m] context-lane hint on the bare product", () => {
    expect(stripAnthropicNativeVendor("anthropic/claude-opus-5-5[1m]")).toBe("claude-opus-5-5[1m]")
    expect(stripAnthropicNativeVendor("claude-opus-5-5[1m]")).toBe("claude-opus-5-5[1m]")
    expect(stripAnthropicNativeVendor("anthropic/claude-opus-5-5[1m]@openrouter")).toBe(
      "anthropic/claude-opus-5-5[1m]",
    )
  })

  it("collapses a direct-anthropic ref to the bare product (the bug fix)", () => {
    expect(stripAnthropicNativeVendor("anthropic/claude-sonnet-4-5")).toBe(
      "claude-sonnet-4-5",
    )
  })

  it("keeps the vendor/product for a GATEWAY-routed anthropic ref", () => {
    // Served through the adapter's base_url → the gateway needs vendor/product;
    // only the @route annotation is peeled.
    expect(stripAnthropicNativeVendor("anthropic/claude-sonnet-4-5@openrouter")).toBe(
      "anthropic/claude-sonnet-4-5",
    )
  })

  it("leaves a non-anthropic gateway ref as bare vendor/product", () => {
    expect(stripAnthropicNativeVendor("z-ai/glm-5.2@openrouter")).toBe("z-ai/glm-5.2")
  })

  it("leaves a non-anthropic llm-endpoint alias as vendor/product", () => {
    expect(stripAnthropicNativeVendor("moonshot/kimi-k2.7-code@llm-endpoint")).toBe(
      "moonshot/kimi-k2.7-code",
    )
  })

  it("leaves an already-bare native id unchanged", () => {
    expect(stripAnthropicNativeVendor("claude-sonnet-5")).toBe("claude-sonnet-5")
  })

  it("leaves a direct non-anthropic vendor/product unchanged", () => {
    expect(stripAnthropicNativeVendor("openai/gpt-4o")).toBe("openai/gpt-4o")
  })

  it("is idempotent on the bared product", () => {
    const bare = stripAnthropicNativeVendor("anthropic/claude-sonnet-4-5")
    expect(stripAnthropicNativeVendor(bare)).toBe(bare)
  })
})

describe("isModelRefString", () => {
  it("returns true for canonical refs", () => {
    expect(isModelRefString("openai/gpt-4o")).toBe(true)
    expect(isModelRefString("openai/gpt-4o@openrouter")).toBe(true)
  })

  it("returns false for bare ids and invalid forms", () => {
    expect(isModelRefString("gpt-4o")).toBe(false)
    expect(isModelRefString("gpt-4o@openrouter")).toBe(false)
    expect(isModelRefString("")).toBe(false)
  })
})

describe("resolveLlmModelRoute", () => {
  beforeEach(() => {
    clearCustomRoutes()
  })

  it("resolves direct vendor route for a direct OpenAI product", () => {
    const route = resolveLlmModelRoute(`openai/${OAI}`)
    expect(route).toBeDefined()
    expect(route!.vendor).toBe("openai")
    expect(route!.product).toBe(OAI)
    expect(route!.route).toBe("openai")
    expect(route!.transport.flavor).toBe("openai")
    expect(route!.pricing.provider).toBe("openai")
    expect(route!.pricing.vendor).toBe("openai")
  })

  it("direct route uses canonical product id after alias resolution", () => {
    const route = resolveLlmModelRoute(`openai/${OAI}`)
    expect(route).toBeDefined()
    expect(route!.canonicalProductId).toBe(resolveAlias(OAI))
  })

  it("resolves distinct OpenRouter route for a product OpenRouter also serves", () => {
    const direct = resolveLlmModelRoute(`openai/${OAI}`)
    const openrouter = resolveLlmModelRoute(`openai/${OAI}@openrouter`)
    expect(openrouter).toBeDefined()
    expect(openrouter!.route).toBe("openrouter")
    expect(openrouter!.transport.flavor).toBe("openrouter")
    expect(openrouter!.pricing.provider).toBe("openrouter")
    // OpenRouter route pricing may differ from direct; here it is the same
    // value in the fixture, but the resolved objects are distinct routes.
    expect(openrouter!.pricing).not.toBe(direct!.pricing)
  })

  it("returns undefined for unknown OpenRouter route", () => {
    const route = resolveLlmModelRoute("openai/nonexistent-model@openrouter")
    expect(route).toBeUndefined()
  })

  it("prices an OpenRouter pinned variant from its own row, not the base row", () => {
    const pinnedKey = firstWhere(
      Object.keys(OPENROUTER_ROUTES),
      key => {
        if (!key.includes(":")) return false
        const base = key.slice(0, key.lastIndexOf(":"))
        const variant = OPENROUTER_ROUTES[key]!
        const baseRow = OPENROUTER_ROUTES[base]
        return baseRow !== undefined && (variant.inputPer1M !== baseRow.inputPer1M || variant.outputPer1M !== baseRow.outputPer1M)
      },
      "OpenRouter variant row whose price differs from its base",
    )
    const route = resolveLlmModelRoute(`${pinnedKey}@openrouter`)
    expect(route).toBeDefined()
    expect(route!.pricing.inputPer1M).toBe(OPENROUTER_ROUTES[pinnedKey]!.inputPer1M)
    expect(route!.pricing.outputPer1M).toBe(OPENROUTER_ROUTES[pinnedKey]!.outputPer1M)
  })

  it("returns undefined when an OpenRouter variant has no row of its own", () => {
    const baseKey = firstWhere(
      Object.keys(OPENROUTER_ROUTES).filter(key => !key.includes(":")),
      key => [...OPENROUTER_VARIANTS, "batch", "tee", "flex"].every(suffix => !(`${key}:${suffix}` in OPENROUTER_ROUTES)),
      "OpenRouter base model with no variant rows",
    )
    for (const suffix of [...OPENROUTER_VARIANTS, "batch", "tee", "flex"]) {
      expect(resolveLlmModelRoute(`${baseKey}:${suffix}@openrouter`), `${baseKey}:${suffix}`).toBeUndefined()
    }
  })

  it("resolves an OpenRouter inference-provider pin through the base model row", () => {
    const route = resolveLlmModelRoute("openai/gpt-4o:azure@openrouter")
    expect(route).toBeDefined()
    expect(route!.ref.inferenceProvider).toBe("azure")
    expect(route!.pricing).toEqual(OPENROUTER_ROUTES["openai/gpt-4o"])
    expect(diagnoseModelRef("openai/gpt-4o:azure@openrouter")?.openRouterAvailable).toBe(true)
    // A provider pin cannot invent a row for a model with no base row.
    expect(resolveLlmModelRoute("openai/nonexistent-model:azure@openrouter")).toBeUndefined()
  })

  it("does not fuzzy-match an unknown canonical direct vendor ref", () => {
    expect(resolveLlmModelRoute("openai/my-gpt-4o")).toBeUndefined()
  })

  it("every OpenRouter route-table reference resolves to the same row via both pricing lookups", () => {
    // `resolvePricingExact` reads the table spread into LLM_PRICING_CATALOG;
    // `resolveLlmModelRoute` reads OPENROUTER_ROUTES directly. Every key —
    // including pinned `:batch` / `:tee` variants — must agree.
    for (const [key, row] of Object.entries(OPENROUTER_ROUTES)) {
      if (!tryParseModelRef(`${key}@openrouter`)) continue
      const route = resolveLlmModelRoute(`${key}@openrouter`)
      expect(route, key).toBeDefined()
      expect(route!.pricing, key).toEqual(row)
      expect(route!.pricing, key).toEqual(resolvePricingExact(key))
    }
  })

  it("resolves distinct Requesty route for a product Requesty also serves", () => {
    const direct = resolveLlmModelRoute(`openai/${OAI}`)
    const requesty = resolveLlmModelRoute(`openai/${OAI}@requesty`)
    expect(requesty).toBeDefined()
    expect(requesty!.route).toBe("requesty")
    expect(requesty!.transport.flavor).toBe("requesty")
    expect(requesty!.pricing.provider).toBe("requesty")
    expect(requesty!.pricing).not.toBe(direct!.pricing)
  })

  it("prices a Requesty-only model that has no direct vendor route", () => {
    // sference/* is served only via Requesty, so the bare ref is unresolvable
    // while the routed ref prices — the case the @route suffix exists for.
    // Picked from the table, not pinned: Requesty retires sference ids fast.
    const [id, pricing] =
      Object.entries(REQUESTY_ROUTES).find(([k]) => k.startsWith("sference/")) ?? []
    expect(id).toBeDefined()
    expect(resolveLlmModelRoute(id!)).toBeUndefined()
    const routed = resolveLlmModelRoute(`${id}@requesty`)
    expect(routed).toBeDefined()
    expect(routed!.pricing.inputPer1M).toBe(pricing!.inputPer1M)
    expect(routed!.pricing.outputPer1M).toBe(pricing!.outputPer1M)
  })

  it("keeps the direct vendor route unchanged by the Requesty table", () => {
    // Regression guard: REQUESTY_ROUTES must not be spread into
    // LLM_PRICING_CATALOG, or a bare openai/<product> would silently pick up
    // Requesty's router pricing.
    const direct = resolveLlmModelRoute(`openai/${OAI}`)
    expect(direct).toBeDefined()
    expect(direct!.route).toBe("openai")
    expect(direct!.pricing.provider).not.toBe("requesty")
  })

  it("returns undefined for unknown Requesty route", () => {
    const route = resolveLlmModelRoute("openai/nonexistent-model@requesty")
    expect(route).toBeUndefined()
  })

  it("resolves an OpenCode Go ref whose route IS its leading segment", () => {
    // The Go tables are keyed `<provider>/<bare-id>`, so `route === vendor`
    // for every ref — which is why the OpenCode branch has to run BEFORE the
    // direct-vendor branch.
    const route = resolveLlmModelRoute(GO_ID)
    expect(route).toBeDefined()
    expect(route!.route).toBe("opencode-go")
    expect(route!.transport.flavor).toBe("opencode-go")
    expect(route!.transport.baseUrl).toBe("https://opencode.ai/zen/go/v1")
    expect(route!.pricing.provider).toBe("opencode-go")
    // `vendor` is the model's BUILDER, independent of the billing rail.
    expect(route!.pricing.vendor).toBe(OPENCODE_GO_ROUTES[GO_ID]!.vendor)
    // An explicit `@opencode-go` suffix is redundant but must resolve the same.
    expect(resolveLlmModelRoute(`${GO_ID}@opencode-go`)?.pricing).toBe(
      route!.pricing,
    )
  })

  it("prices the SAME Claude model differently on Zen than direct Anthropic", () => {
    const direct = resolveLlmModelRoute(CLAUDE)
    const zen = resolveLlmModelRoute(`opencode/${CLAUDE}`)
    expect(direct).toBeDefined()
    expect(zen).toBeDefined()
    expect(direct!.route).toBe("anthropic")
    expect(zen!.route).toBe("opencode")
    expect(zen!.transport.baseUrl).toBe("https://opencode.ai/zen/v1")
    expect(zen!.pricing.provider).toBe("opencode")
    expect(zen!.pricing.vendor).toBe("anthropic")
    // Two distinct billing rails → two distinct pricing objects.
    expect(zen!.pricing).not.toBe(direct!.pricing)
  })

  it("keeps the direct vendor route unchanged by the OpenCode tables", () => {
    // Regression guard, same class as the Requesty one: OPENCODE_ZEN_ROUTES
    // carries first-party products (Anthropic, OpenAI, Moonshot) under BARE
    // product ids. Spread into LLM_PRICING_CATALOG, those would silently repoint
    // every first-party bare id at OpenCode's router pricing — and that map
    // feeds credit cost. The route lives in the key's leading segment
    // instead, so a bare id keeps meaning direct-vendor.
    const bareIn = (table: Record<string, unknown>) =>
      firstWhere(
        Object.keys(table).filter(id => !id.includes(":") && !id.includes("/")),
        id => `opencode/${id}` in OPENCODE_ZEN_ROUTES,
        "first-party product served by Zen"
      )
    for (const [bare, provider] of [
      [bareIn(ANTHROPIC_GENERATED_PRICING), "anthropic"],
      [bareIn(OPENAI_GENERATED_PRICING), "openai"],
      [bareIn(MOONSHOT_GENERATED_PRICING), "moonshot"],
    ] as const) {
      const direct = resolveLlmModelRoute(bare)
      expect(direct, bare).toBeDefined()
      expect(direct!.pricing.provider).toBe(provider)
    }
  })

  it("returns undefined for an id the OpenCode endpoint does not serve", () => {
    // Go-only and Zen-only ids do NOT leak across the two endpoints.
    expect(resolveLlmModelRoute("opencode-go/nonexistent-model")).toBeUndefined()
    expect(resolveLlmModelRoute("opencode/ox-alpha-free")).toBeUndefined()
    // A Go-only id never resolves on the Zen endpoint: swap the prefix.
    const goOnly = Object.keys(OPENCODE_GO_ROUTES).find(
      id => !(`opencode/${id.replace(/^opencode-go\//, "")}` in OPENCODE_ZEN_ROUTES)
    )
    if (goOnly) {
      expect(resolveLlmModelRoute(goOnly.replace(/^opencode-go\//, "opencode/"))).toBeUndefined()
    }
  })

  it("enumerates each OpenCode endpoint's full surface with bare, spawnable ids", () => {
    const go = listRouterLlmRoutes("opencode-go")
    const zen = listRouterLlmRoutes("opencode")
    // Bounds, not exact counts: these tables are catalog-synced, and an
    // exact-length pin reddens the weekly "Regenerate catalog data" job
    // outright the moment either endpoint's live roster gains or loses a
    // model — before it ever reaches the reviewable sync PR. Same pattern
    // as the openrouter/requesty/huggingface enumeration tests below. The
    // floors sit well under the live counts (31 Go / 84 Zen on 2026-10-10,
    // once models.dev-deprecated models are dropped) so a retirement or two
    // doesn't trip them.
    expect(go.length).toBeGreaterThan(20)
    expect(zen.length).toBeGreaterThan(50)
    // No `@route` annotation: route === vendor, so `formatModelRef` drops it
    // and the enumerated id is exactly what a caller passes to `agent_start`.
    expect(go.map(r => formatModelRef(r.ref))).toContain(GO_ID)
    expect(go.every(r => !formatModelRef(r.ref).includes("@"))).toBe(true)
    expect(zen.map(r => formatModelRef(r.ref))).toContain(ZEN_ID)
  })

  it("resolves registered custom route", () => {
    const config: CustomRouteConfig = {
      label: "Operator proxy",
      flavor: "openai",
      baseUrl: "http://localhost:8080/v1",
      authEnv: "ACME_PROXY_API_KEY",
      availability: "preview",
      limits: { contextWindow: 128_000 },
      pricing: { inputPer1M: 1.0, outputPer1M: 2.0 },
    }
    registerCustomRoute("acme-proxy", config)

    const route = resolveLlmModelRoute(`openai/${OAI}@acme-proxy`)
    expect(route).toBeDefined()
    expect(route!.route).toBe("acme-proxy")
    expect(route!.transport.flavor).toBe("openai")
    expect(route!.transport.baseUrl).toBe("http://localhost:8080/v1")
    expect(route!.availability).toBe("preview")
    expect(route!.limits.contextWindow).toBe(128_000)
    expect(route!.pricing.inputPer1M).toBe(1.0)
    expect(route!.pricing.outputPer1M).toBe(2.0)
  })

  it("custom route falls back to product pricing when no override given", () => {
    registerCustomRoute("acme-proxy", { flavor: "openai" })
    const direct = resolveLlmModelRoute(`openai/${OAI}`)!
    const route = resolveLlmModelRoute(`openai/${OAI}@acme-proxy`)
    expect(route).toBeDefined()
    expect(route!.pricing.inputPer1M).toBe(direct.pricing.inputPer1M)
    expect(route!.pricing.outputPer1M).toBe(direct.pricing.outputPer1M)
    expect(route!.pricing.provider).toBe("openai")
  })

  it("returns undefined for unregistered custom route", () => {
    const route = resolveLlmModelRoute(`openai/${OAI}@unknown-proxy`)
    expect(route).toBeUndefined()
  })

  // ── llm-endpoint built-in proxy route (PR-5) ──────────────────────────────
  // The runtime registers this route at daemon boot via `registerBuiltinRoutes`
  // (packages/runtime/src/builtin-routes.ts) with the SAME config asserted here,
  // derived from the `llm-endpoint` gateway preset. model-catalog can't depend
  // on the runtime (wrong direction), so these tests register it directly — the
  // route-identity contract the runtime relies on.
  const LLM_ENDPOINT_CONFIG: CustomRouteConfig = {
    label: "LLM Endpoint",
    flavor: "anthropic",
    baseUrl: "http://localhost:18090",
    authEnv: "LLM_ENDPOINT_API_KEY",
  }

  it("resolves a curated <vendor>/<product>@llm-endpoint ref (Anthropic surface)", () => {
    registerCustomRoute("llm-endpoint", LLM_ENDPOINT_CONFIG)
    const route = resolveLlmModelRoute("moonshot/kimi-k2.7-code@llm-endpoint")
    expect(route).toBeDefined()
    expect(route!.route).toBe("llm-endpoint")
    expect(route!.vendor).toBe("moonshot")
    expect(route!.product).toBe("kimi-k2.7-code")
    expect(route!.transport.flavor).toBe("anthropic")
    expect(route!.transport.baseUrl).toBe("http://localhost:18090")
    expect(route!.availability).toBe("available")
  })

  it("resolves a routeless product on @llm-endpoint via DEFAULT_PRICING", () => {
    // A product with NO direct pricing catalog entry ("routeless") still
    // resolves through the custom route — the custom branch falls back to
    // DEFAULT_PRICING rather than dropping the ref, so the proxy can serve
    // upstreams the catalog has never priced.
    registerCustomRoute("llm-endpoint", LLM_ENDPOINT_CONFIG)
    const route = resolveLlmModelRoute("acme/no-such-model-xyz@llm-endpoint")
    expect(route).toBeDefined()
    expect(route!.route).toBe("llm-endpoint")
    expect(route!.transport.flavor).toBe("anthropic")
    expect(route!.transport.baseUrl).toBe("http://localhost:18090")
    expect(route!.pricing.inputPer1M).toBe(0.15)
    expect(route!.pricing.outputPer1M).toBe(0.6)
  })

  it("returns undefined for a @llm-endpoint ref when the route is unregistered", () => {
    // No registerCustomRoute this test (beforeEach cleared the map) → the ref
    // does not resolve, proving the built-in registration is load-bearing.
    const route = resolveLlmModelRoute("moonshot/kimi-k2.7-code@llm-endpoint")
    expect(route).toBeUndefined()
  })

  it("returns undefined for an unregistered @bogus-route even alongside llm-endpoint", () => {
    registerCustomRoute("llm-endpoint", LLM_ENDPOINT_CONFIG)
    expect(resolveLlmModelRoute("moonshot/kimi-k2.7-code@bogus-route")).toBeUndefined()
  })

  it("preserves legacy bare id compatibility", () => {
    const route = resolveLlmModelRoute(OAI)
    expect(route).toBeDefined()
    expect(route!.vendor).toBe("openai")
    expect(route!.product).toBe(OAI)
    expect(route!.route).toBe("openai")
    expect(route!.ref.raw).toBe(OAI)
  })

  it("returns undefined for unknown bare id", () => {
    const route = resolveLlmModelRoute("totally-unknown-model-xyz")
    expect(route).toBeUndefined()
  })

  it("accepts a pre-parsed ModelRef", () => {
    const ref = parseModelRef("anthropic/claude-sonnet-4.5@openrouter")
    const route = resolveLlmModelRoute(ref)
    expect(route).toBeDefined()
    expect(route!.vendor).toBe("anthropic")
    expect(route!.route).toBe("openrouter")
  })

  // The HuggingFace table is regenerated from the live router on every
  // catalog sync, so provider membership per model drifts (providers drop or
  // add models, or start reporting pricing/context for rows that were sparse).
  // Hardcoding a real model + provider pair made this suite go red on data
  // refreshes, so it runs against a synthetic row installed for the duration
  // of the block. The resolver behaviour asserted is unchanged.
  describe("HuggingFace route", () => {
    const FIXTURE_ID = "fixture-org/fixture-model-31B"
    const fixture: HuggingFaceRoute = {
      wireId: FIXTURE_ID,
      providers: [
        {
          provider: "fixture-pricey",
          status: "live",
          contextLength: 262144,
          inputPer1M: 0.5,
          outputPer1M: 1.5,
        },
        {
          provider: "fixture-cheap",
          status: "live",
          contextLength: 131072,
          inputPer1M: 0.1,
          outputPer1M: 0.3,
        },
        // Live but carries no pricing/context_length at all.
        { provider: "fixture-sparse", status: "live" },
      ],
    }

    beforeAll(() => {
      HUGGINGFACE_ROUTES[FIXTURE_ID] = fixture
    })
    afterAll(() => {
      delete HUGGINGFACE_ROUTES[FIXTURE_ID]
    })

    it("prices from the cheapest live provider when no inferenceProvider pin is given", () => {
      const route = resolveLlmModelRoute(`${FIXTURE_ID}@huggingface`)
      expect(route).toBeDefined()
      expect(route!.route).toBe("huggingface")
      expect(route!.transport).toEqual({
        flavor: "openai",
        baseUrl: "https://router.huggingface.co/v1",
      })
      expect(route!.pricing.provider).toBe("huggingface")
      expect(route!.pricing.vendor).toBe("fixture-org")
      expect(route!.pricing.inputPer1M).toBe(0.1)
      expect(route!.pricing.outputPer1M).toBe(0.3)
      // Largest context across providers.
      expect(route!.limits.contextWindow).toBe(262144)
    })

    it("prices from the pinned inferenceProvider when the pin is a priced provider", () => {
      const route = resolveLlmModelRoute(`${FIXTURE_ID}:fixture-pricey@huggingface`)
      expect(route).toBeDefined()
      expect(route!.pricing.inputPer1M).toBe(0.5)
      expect(route!.pricing.outputPer1M).toBe(1.5)
      expect(route!.limits.contextWindow).toBe(262144)
    })

    it("falls back to default pricing and no context limit for a pinned sparse provider", () => {
      const route = resolveLlmModelRoute(`${FIXTURE_ID}:fixture-sparse@huggingface`)
      expect(route).toBeDefined()
      expect(route!.pricing.provider).toBe("huggingface")
      expect(route!.limits.contextWindow).toBeUndefined()
    })

    it("returns undefined when the pinned inferenceProvider does not serve the model", () => {
      expect(
        resolveLlmModelRoute(`${FIXTURE_ID}:fixture-absent@huggingface`)
      ).toBeUndefined()
    })

    it("resolves a real table row without a pin (smoke against live data)", () => {
      const [id] = Object.keys(HUGGINGFACE_ROUTES).filter((k) => k !== FIXTURE_ID)
      expect(id).toBeDefined()
      const route = resolveLlmModelRoute(`${id}@huggingface`)
      expect(route?.route).toBe("huggingface")
    })

    it("returns undefined for an unknown HuggingFace model", () => {
      const route = resolveLlmModelRoute(
        "totally-unknown-org/totally-unknown-model@huggingface"
      )
      expect(route).toBeUndefined()
    })

    it("exposes every priced live host as a per-host row", () => {
      const route = resolveLlmModelRoute(`${FIXTURE_ID}@huggingface`)
      const endpoints = route!.pricing.endpoints ?? []
      // The sparse host quotes no price, so it is not a rate row.
      expect(endpoints.map(e => e.tag)).toEqual(["fixture-pricey", "fixture-cheap"])
      expect(endpoints.map(e => e.inputPer1M)).toEqual([0.5, 0.1])
      expect(endpoints.map(e => e.outputPer1M)).toEqual([1.5, 0.3])
      // `tag` is the pin the caller passes (`:fixture-cheap@huggingface`), and
      // `providerName` falls back to the slug when the source has no human name.
      expect(endpoints.map(e => e.providerName)).toEqual(["fixture-pricey", "fixture-cheap"])
      // The table keeps only live hosts, so every row is available by fact.
      expect(endpoints.every(e => e.available)).toBe(true)
      for (const endpoint of endpoints) {
        expect(LlmPricingEndpointSchema.safeParse(endpoint).success).toBe(true)
      }
    })

    it("carries the date its host rows last changed", () => {
      const [id, row] = firstWhere(
        Object.entries(HUGGINGFACE_ROUTES),
        ([key, value]) => key !== FIXTURE_ID && value.fetchedAt !== undefined,
        "HuggingFace route with a fetchedAt stamp"
      )
      expect(id).toBeDefined()
      const route = resolveLlmModelRoute(`${id}@huggingface`)
      expect(route!.pricing.endpointsAsOf).toBe(row.fetchedAt)
      expect(route!.pricing.endpointsAsOf).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    })
  })
})

describe("listRouterLlmRoutes", () => {
  it("resolves every OpenRouter route table entry that round-trips through the ref grammar", () => {
    const routes = listRouterLlmRoutes("openrouter")
    expect(routes.length).toBeGreaterThan(100)
    expect(routes.every(r => r.route === "openrouter")).toBe(true)
    // Every resolved id parses back cleanly to the same route.
    for (const r of routes.slice(0, 20)) {
      expect(formatModelRef(r.ref)).toContain("@openrouter")
    }
  })

  it("resolves Requesty routes that round-trip, skipping keys the ref grammar can't express", () => {
    const routes = listRouterLlmRoutes("requesty")
    expect(routes.length).toBeGreaterThan(0)
    expect(routes.every(r => r.route === "requesty")).toBe(true)
    // A key packing a second `@` into the product (region-qualified, e.g.
    // `azure/<model>@<region>`) collides with the `@route` suffix and can't
    // round-trip through parseModelRef's single-`@` grammar; a key nesting an
    // upstream provider (`<a>/<b>/<model>`) leaves a `/` in its product. Both
    // are skipped rather than crashing enumeration, while a plain
    // `vendor/product` key resolves. Asserted against whichever keys the
    // synced table carries, so retirements can't pin this test.
    const listed = new Set(routes.map(r => `${r.vendor}/${r.product}`))
    const keys = Object.keys(REQUESTY_ROUTES)
    for (const key of keys.filter(k => k.includes("@") || k.split("/").length > 2)) {
      expect(listed.has(key), key).toBe(false)
    }
    const plain = keys.filter(k => !k.includes("@") && k.split("/").length === 2)
    expect(plain.length).toBeGreaterThan(0)
    expect(routes.length).toBeLessThanOrEqual(keys.length)
    expect(plain.filter(k => listed.has(k)).length).toBeGreaterThan(0)
  })

  it("resolves every HuggingFace route table entry", () => {
    const routes = listRouterLlmRoutes("huggingface")
    expect(routes.length).toBeGreaterThan(0)
    expect(routes.every(r => r.route === "huggingface")).toBe(true)
  })

  it("returns an empty list for a non-router provider", () => {
    expect(listRouterLlmRoutes("anthropic")).toEqual([])
    expect(listRouterLlmRoutes("no-such-router")).toEqual([])
  })
})

describe("diagnoseModelRef", () => {
  beforeEach(() => {
    clearCustomRoutes()
  })

  it("reports direct and OpenRouter availability for ambiguous vendor/product", () => {
    const diag = diagnoseModelRef(`openai/${OAI}`)
    expect(diag).toBeDefined()
    expect(diag!.directAvailable).toBe(true)
    expect(diag!.openRouterAvailable).toBe(true)
    expect(diag!.customRouteAvailable).toBe(false)
    expect(diag!.note).toContain("@openrouter")
  })

  it("reports legacy bare id note", () => {
    const diag = diagnoseModelRef(OAI)
    expect(diag).toBeDefined()
    expect(diag!.legacyBareId).toBe(true)
    expect(diag!.note).toContain("legacy form")
  })

  it("reports custom route availability", () => {
    registerCustomRoute("acme-proxy", { flavor: "openai" })
    const diag = diagnoseModelRef(`openai/${OAI}@acme-proxy`)
    expect(diag).toBeDefined()
    expect(diag!.customRouteAvailable).toBe(true)
  })

  it("returns undefined for unknown bare id", () => {
    const diag = diagnoseModelRef("unknown-model-xyz")
    expect(diag).toBeUndefined()
  })
})

describe("resolveRoutePricingRow — the pricing row behind any spelling of an id", () => {
  // Picked from the committed table, never named: the syncs rewrite it.
  const [id] = firstWhere(
    Object.entries(OPENROUTER_ROUTES),
    ([, row]) => (row.endpoints?.length ?? 0) > 0,
    "OpenRouter route with per-host endpoints"
  )

  it("resolves the canonical `vendor/product@route` form", () => {
    expect(resolveRoutePricingRow(`${id}@openrouter`)).toBe(OPENROUTER_ROUTES[id])
  })

  it("resolves the router-prefixed `<router>/<vendor>/<product>` form adapters declare", () => {
    // A gateway adapter declares a router model as `openrouter/z-ai/glm-5.2`,
    // which the strict parser rejects (a product may not carry a slash), so
    // the helper retries it as `vendor/product@route` rather than answering
    // "unknown".
    expect(resolveRoutePricingRow(`openrouter/${id}`)).toBe(OPENROUTER_ROUTES[id])
  })

  it("returns undefined (never throws) for an id no route knows", () => {
    expect(resolveRoutePricingRow("openrouter/zz/nope-nope")).toBeUndefined()
    expect(resolveRoutePricingRow("")).toBeUndefined()
  })
})
