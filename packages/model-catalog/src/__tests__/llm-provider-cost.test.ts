import { describe, expect, it } from "vitest"
import { llmProviderCost, type LLMProviderCost, type LLMPricing } from "../index.js"
import { llmProviderCost as llmProviderCostFromLlmSubpath } from "../llm/index.js"

describe("llmProviderCost public export", () => {
  it("is exported from both the package root and the llm subpath", () => {
    expect(llmProviderCost).toBe(llmProviderCostFromLlmSubpath)
  })

  it("prices one usage line from a row, flattening prompt-length tiers", () => {
    const row: LLMPricing = {
      inputPer1M: 0.1,
      outputPer1M: 0.5,
      cacheReadMultiplier: 0.1,
      cacheWriteMultiplier: 1.25,
      tiers: [
        {
          aboveInputTokens: 100_000,
          inputPer1M: 0.5,
          outputPer1M: 2.5,
          cacheReadMultiplier: 0.1,
          cacheWriteMultiplier: 1.25,
        },
      ],
    }
    // Prompt length 112k (10k uncached + 100k cache-read + 1k 5m write + 1k 1h write)
    // crosses the 100k tier, so every meter bills at the tier's rates.
    const cost: LLMProviderCost = llmProviderCost(row, {
      inputTokens: 10_000,
      outputTokens: 20_000,
      cacheReadInputTokens: 100_000,
      cacheCreationInputTokens: 1_000,
      cacheCreation1hInputTokens: 1_000,
    })
    expect(cost.pricing.inputPer1M).toBe(0.5)
    expect(cost.pricing.outputPer1M).toBe(2.5)
    expect(cost.inputUsd).toBeCloseTo(0.01 * 0.5, 12)
    expect(cost.cacheReadUsd).toBeCloseTo(0.1 * 0.5 * 0.1, 12)
    expect(cost.cacheWriteUsd).toBeCloseTo(0.001 * 0.5 * 1.25 + 0.001 * 0.5 * 1.25, 12)
    expect(cost.outputUsd).toBeCloseTo(0.02 * 2.5, 12)
    expect(cost.productionCost).toBeCloseTo(cost.inputUsd + cost.cacheReadUsd + cost.cacheWriteUsd + cost.outputUsd, 12)
  })

  it("falls back to the 5-minute cache write rate when no 1-hour rate is published", () => {
    const row: LLMPricing = {
      inputPer1M: 3,
      outputPer1M: 15,
      cacheWriteMultiplier: 1.25,
    }
    const cost = llmProviderCost(row, {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreation1hInputTokens: 1_000_000,
    })
    expect(cost.cacheWrite1h).toBe(1.25)
    expect(cost.productionCost).toBeCloseTo(3.75, 12)
  })

  it("refuses variable-priced rows whose 0/0 rates are placeholders", () => {
    expect(() =>
      llmProviderCost({ inputPer1M: 0, outputPer1M: 0, variablePricing: true }, { inputTokens: 1, outputTokens: 1 })
    ).toThrow(/variable-priced/)
  })
})
