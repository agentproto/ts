import { describe, expect, it } from "vitest"
import {
  calculateLLMCost,
  getProviderBatchFacet,
  resolveBatchFacet,
  resolveBatchPricing,
} from "../index.js"
import { resolveModelRoute, resolvePricingExact } from "../llm/index.js"
import { createModelCatalogPriceBook } from "../pricebook/index.js"
import { resolveLlmModelRoute } from "../route-identity/index.js"

describe("LLM batch catalog", () => {
  it.each([
    ["anthropic", 0.5],
    ["openai", 0.5],
    ["google", 0.5],
    ["mistral", 0.5],
    ["xai", 0.8],
  ])("exposes the native %s batch service", (provider, multiplier) => {
    expect(getProviderBatchFacet(provider)).toMatchObject({
      supported: true,
      multiplier,
      windowMs: 86_400_000,
      cancellation: "supported",
    })
  })

  it("distinguishes known unsupported providers and unpublished model support", () => {
    expect(getProviderBatchFacet("deepseek")?.supported).toBe(false)
    expect(getProviderBatchFacet("unknown")).toBeUndefined()
    expect(resolveBatchFacet("openai/gpt-4o")).toBeUndefined()
    expect(resolveBatchFacet("gemini-2.5-flash-lite-unlisted")).toBeUndefined()
    expect(resolveBatchFacet("grok-4-0709")).toBeUndefined()
    expect(resolveModelRoute("gpt-4o")?.batch).toMatchObject({
      supported: true, multiplier: 0.5, maxRequests: 50_000, maxBytes: 200_000_000, webhook: true,
    })
    expect(resolveLlmModelRoute("openai/gpt-4o")?.batch?.multiplier).toBe(0.5)
    expect(resolveLlmModelRoute("openai/gpt-4o@openrouter")?.batch).toBeUndefined()
    expect(getProviderBatchFacet("mistral")?.maxInlineRequests).toBe(9_999)
  })

  it("uses explicit batch prices once and preserves legacy suffix pricing", () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 }
    expect(resolveBatchPricing("gpt-4o")).toEqual(resolvePricingExact("gpt-4o:batch"))
    const explicitCost = calculateLLMCost("gpt-4o:batch", usage).baseCostUsd
    expect(explicitCost).toBeGreaterThan(0)
    expect(calculateLLMCost("gpt-4o", usage, { billing: "batch" }).baseCostUsd).toBe(explicitCost)
    expect(calculateLLMCost("gpt-4o:batch", usage, { billing: "batch" }).baseCostUsd).toBe(explicitCost)
  })

  it("applies the model multiplier to the selected tier and cache meters", () => {
    const usage = { inputTokens: 200_000, outputTokens: 100_000, cacheReadInputTokens: 100_000 }
    const model = "grok-4.3"
    const standard = calculateLLMCost(model, usage).baseCostUsd
    expect(standard).toBeGreaterThan(0)
    expect(calculateLLMCost(model, usage, { billing: "batch" }).baseCostUsd).toBeCloseTo(standard * 0.8)
  })

  it("uses the standard cache rate for Gemini 2.5", () => {
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 1_000_000 }
    const model = "gemini-2.5-flash-lite"
    const standard = calculateLLMCost(model, usage).baseCostUsd
    expect(calculateLLMCost(model, usage, { billing: "batch" }).baseCostUsd).toBeCloseTo(standard)
    expect(resolveBatchPricing(model)).toMatchObject({ outputPer1M: 0.2 })
  })

  it("rejects native batch pricing for a route without a published batch rate", () => {
    expect(() => calculateLLMCost("openai/gpt-4o", { inputTokens: 1, outputTokens: 1 }, { billing: "batch" }))
      .toThrow("No native batch pricing")
  })

  it("quotes metered batch usage and refuses unknown rates through the price book", () => {
    const book = createModelCatalogPriceBook()
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 }
    const event = { kind: "llm", billing: "batch", detail: { kind: "llm", ...usage } } as const
    expect(book.cost({ ...event, model: "gpt-4o" })).toEqual({
      amount: calculateLLMCost("gpt-4o", usage, { billing: "batch" }).baseCostUsd,
      currency: "USD",
    })
    expect(book.cost({ ...event, model: "openai/gpt-4o" })).toBeNull()
  })
})
