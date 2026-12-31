import { describe, expect, it } from "vitest"
import {
  LlmPricingSchema,
  llmTextCapabilities,
  resolveLlmTextCapabilities,
  resolvePricing,
  resolvePricingExact,
  type LLMPricing,
} from "../index.js"
import { clearCustomRoutes, registerCustomRoute, resolveLlmModelRoute } from "../route-identity/index.js"
import { HUGGINGFACE_ROUTES } from "../llm/huggingface-routes.generated.js"
import { OPENROUTER_ROUTES } from "../llm/openrouter-routes.generated.js"
import { REQUESTY_ROUTES } from "../llm/requesty-routes.generated.js"

describe("LLM text capabilities", () => {
  it("projects only the source-reported capability fields from a pricing row", () => {
    expect(llmTextCapabilities(undefined)).toBeUndefined()
    const bare: LLMPricing = { inputPer1M: 1, outputPer1M: 2 }
    expect(llmTextCapabilities(bare)).toEqual({})
    expect(
      llmTextCapabilities({
        ...bare,
        supportsTools: true,
        supportsImageInput: false,
        reasoning: true,
      })
    ).toEqual({ tools: true, imageInput: false, reasoning: true })
  })

  it("resolves per-model capabilities from the exact catalog row", () => {
    const found = Object.entries(OPENROUTER_ROUTES).find(
      ([, r]) => r.reasoning === true || r.supportsTools !== undefined || r.supportsImageInput !== undefined
    )
    if (!found) throw new Error("no OpenRouter row with capability fields")
    const [key, row] = found
    const expected = llmTextCapabilities(row)!
    expect(expected).toEqual(
      Object.fromEntries(
        Object.entries({
          tools: row.supportsTools,
          imageInput: row.supportsImageInput,
          reasoning: row.reasoning,
        }).filter(([, value]) => value !== undefined)
      )
    )
    expect(resolveLlmTextCapabilities(key)).toEqual(expected)
    expect(resolveLlmTextCapabilities("totally-unknown-model-xyz")).toBeUndefined()
  })

  it("does not fuzzy-match an unknown bare or direct ref to another model's capabilities", () => {
    // `resolvePricing` still has its substring fallback for legacy callers,
    // but capability lookup must not inherit another model's row from it.
    expect(resolvePricing("my-gpt-4o")).toBeDefined()
    expect(resolvePricingExact("my-gpt-4o")).toBeUndefined()
    expect(resolveLlmTextCapabilities("my-gpt-4o")).toBeUndefined()
    expect(resolveLlmTextCapabilities("openai/my-gpt-4o")).toBeUndefined()
  })

  it("does not treat a custom route's default-pricing fallback as a known row", () => {
    registerCustomRoute("acme-proxy", { flavor: "openai" })
    try {
      const ref = "acme/local-model@acme-proxy"
      expect(resolveLlmModelRoute(ref)?.pricingFallback).toBe(true)
      expect(resolveLlmTextCapabilities(ref)).toBeUndefined()
    } finally {
      clearCustomRoutes()
    }
  })

  it("carries source capabilities into Requesty route pricing", () => {
    const found = Object.entries(REQUESTY_ROUTES).find(
      ([key, row]) =>
        !key.includes("@") &&
        key.split("/").length === 2 &&
        (row.supportsTools !== undefined || row.supportsImageInput !== undefined || row.reasoning !== undefined)
    )
    if (!found) throw new Error("no Requesty row with capability fields")
    const [key, row] = found
    const route = resolveLlmModelRoute(`${key}@requesty`)
    expect(route).toBeDefined()
    expect(llmTextCapabilities(route!.pricing)).toEqual(llmTextCapabilities(row))
    expect(resolveLlmTextCapabilities(`${key}@requesty`)).toEqual(llmTextCapabilities(row))
  })

  it("exposes HuggingFace model-level capabilities on the resolved route", () => {
    const found = Object.entries(HUGGINGFACE_ROUTES).find(
      ([, row]) => row.reasoning !== undefined || row.supportsImageInput !== undefined
    )
    if (!found) throw new Error("no HuggingFace route with capability fields")
    const [key, row] = found
    const route = resolveLlmModelRoute(`${key}@huggingface`)
    expect(route).toBeDefined()
    if (row.reasoning !== undefined) expect(route!.pricing.reasoning).toBe(row.reasoning)
    if (row.supportsImageInput !== undefined) {
      expect(route!.pricing.supportsImageInput).toBe(row.supportsImageInput)
    }
    if (route!.pricing.supportsTools !== undefined) {
      expect(typeof route!.pricing.supportsTools).toBe("boolean")
    }
    expect(resolveLlmTextCapabilities(`${key}@huggingface`)).toEqual(llmTextCapabilities(route!.pricing))
  })

  it("keeps the pricing schema in sync with the capability fields", () => {
    const parsed = LlmPricingSchema.parse({
      inputPer1M: 1,
      outputPer1M: 2,
      creditInputPer1M: 1,
      creditOutputPer1M: 2,
      supportsTools: true,
      supportsImageInput: true,
      reasoning: true,
    })
    expect(parsed).toMatchObject({
      supportsTools: true,
      supportsImageInput: true,
      reasoning: true,
    })
  })

  it("cannot invent capabilities for a known model with a sparse pricing row", () => {
    const sparse = Object.entries(REQUESTY_ROUTES).find(
      ([, row]) =>
        row.supportsTools === undefined &&
        row.supportsImageInput === undefined &&
        row.reasoning === undefined
    )
    if (!sparse) return
    expect(llmTextCapabilities(sparse[1])).toEqual({})
    const row = resolvePricingExact(sparse[0])
    if (row) expect(llmTextCapabilities(row)).toEqual({})
  })
})
