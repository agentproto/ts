/**
 * Cache write at two lifetimes. A route that serves both a 5-minute and a
 * 1-hour cache write has two prices; billing every write at the 5-minute rate
 * under-counts 1-hour writes by 37.5% on Claude routes (1.25x vs 2x of input).
 *
 * Prices below are the public Requesty / OpenRouter route tables as committed
 * (Requesty `/v1/models`, OpenRouter `/v1/models` snapshots in catalog-sync):
 * they are listed prices, not yet checked by a paid call.
 */
import { describe, expect, it, vi } from "vitest"
import { calculateCost } from "../cost/index.js"
import { DEFAULT_PRICING, calculateLLMCreditCost } from "../llm/index.js"
import { llmProviderCost, type LLMPricing } from "../llm/catalog.js"
import { OPENROUTER_ROUTES } from "../llm/openrouter-routes.generated.js"
import { REQUESTY_ROUTES } from "../llm/requesty-routes.generated.js"
import { createModelCatalogPriceBook } from "../pricebook/index.js"

const M = 1_000_000
const read = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: M }
const write5m = { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: M }
const write1h = { inputTokens: 0, outputTokens: 0, cacheCreation1hInputTokens: M }

// Three routes of the same model (Claude Sonnet 4.5): one Requesty route at
// list price and two regional Requesty routes priced 10% higher. Only
// bedrock routes are pinned: the synced roster no longer lists the vertex
// ones, and a test must not depend on a route the vendor can retire.
const ROUTES: Array<[string, LLMPricing, { read: number; w5m: number; w1h: number }]> = [
  ["requesty bedrock/claude-sonnet-4-5", REQUESTY_ROUTES["bedrock/claude-sonnet-4-5"]!, { read: 0.3, w5m: 3.75, w1h: 6 }],
  ["requesty bedrock/claude-sonnet-4-5@eu-west-1", REQUESTY_ROUTES["bedrock/claude-sonnet-4-5@eu-west-1"]!, { read: 0.33, w5m: 4.125, w1h: 6.6 }],
  ["requesty bedrock/claude-sonnet-4-5@eu-central-1", REQUESTY_ROUTES["bedrock/claude-sonnet-4-5@eu-central-1"]!, { read: 0.33, w5m: 4.125, w1h: 6.6 }],
]

describe("cache read, 5-minute write and 1-hour write on three routes of one model", () => {
  for (const [name, row, want] of ROUTES) {
    it(name, () => {
      expect(row).toBeDefined()
      expect(llmProviderCost(row, read).productionCost).toBeCloseTo(want.read, 9)
      expect(llmProviderCost(row, write5m).productionCost).toBeCloseTo(want.w5m, 9)
      expect(llmProviderCost(row, write1h).productionCost).toBeCloseTo(want.w1h, 9)
      // Billing 1-hour writes at the 5-minute rate would miss 37.5%.
      expect(1 - want.w5m / want.w1h).toBeCloseTo(0.375, 9)
    })
  }

  it("OpenRouter carries the same 1-hour write multiplier for the same model", () => {
    const row = OPENROUTER_ROUTES["anthropic/claude-sonnet-4.5"]!
    expect(row.cacheWriteMultiplier).toBe(1.25)
    expect(row.cacheWrite1hMultiplier).toBe(2)
    expect(llmProviderCost(row, write1h).productionCost).toBeCloseTo(6, 9)
  })
})

describe("variable-priced routes", () => {
  it("cannot be billed from their 0/0 placeholders", () => {
    const row = OPENROUTER_ROUTES["openrouter/auto"]!
    expect(row.variablePricing).toBe(true)
    expect(row.inputPer1M).toBe(0)
    expect(row.outputPer1M).toBe(0)
    expect(() => llmProviderCost(row, { inputTokens: M, outputTokens: M })).toThrow(/variable-priced/)
  })

  it("falls back to DEFAULT_PRICING with isFallback and a warning in calculateLLMCreditCost", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const result = calculateLLMCreditCost("openrouter/auto", { inputTokens: M, outputTokens: M })
      expect(result.isFallback).toBe(true)
      expect(result.productionCost).toBeCloseTo(DEFAULT_PRICING.inputPer1M + DEFAULT_PRICING.outputPer1M, 9)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("variable pricing"))
    } finally {
      warn.mockRestore()
    }
  })
})

describe("1-hour writes in the cost paths", () => {
  const row: LLMPricing = { inputPer1M: 3, outputPer1M: 15, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.25, cacheWrite1hMultiplier: 2 }

  it("adds all meters of one request", () => {
    const c = llmProviderCost(row, { inputTokens: M, outputTokens: M, cacheReadInputTokens: M, cacheCreationInputTokens: M, cacheCreation1hInputTokens: M })
    expect(c.productionCost).toBeCloseTo(3 + 15 + 0.3 + 3.75 + 6, 9)
  })

  it("falls back to the 5-minute rate when the route publishes no 1-hour rate", () => {
    const { cacheWrite1hMultiplier: _drop, ...noOneHour } = row
    expect(llmProviderCost(noOneHour, write1h).productionCost).toBeCloseTo(3.75, 9)
  })

  it("counts 1-hour writes in the prompt length used to pick a tier", () => {
    const tiered: LLMPricing = { ...row, tiers: [{ aboveInputTokens: 100_000, inputPer1M: 6, outputPer1M: 22.5, cacheWrite1hMultiplier: 2 }] }
    const c = llmProviderCost(tiered, { inputTokens: 0, outputTokens: 0, cacheCreation1hInputTokens: 150_000 })
    expect(c.productionCost).toBeCloseTo(0.15 * 6 * 2, 9)
  })

  it("is billed through calculateCost on a catalog model, apart from 5-minute writes", () => {
    const id = "claude-sonnet-4-5"
    const a = calculateCost(id, { kind: "llm", inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: M })
    const b = calculateCost(id, { kind: "llm", inputTokens: 0, outputTokens: 0, cacheCreation1hInputTokens: M })
    // A native row without a published 1-hour rate bills 1-hour writes at the 5-minute rate (never less).
    expect(b.baseCostUsd).toBeGreaterThanOrEqual(a.baseCostUsd)
  })

  it("is accepted by the price book as part of an LLM detail, and rejected when invalid", () => {
    const book = createModelCatalogPriceBook()
    const id = "claude-sonnet-4-5"
    const ok = book.cost({ kind: "llm", model: id, detail: { kind: "llm", inputTokens: 0, outputTokens: 0, cacheCreation1hInputTokens: M } } as never)
    expect(ok?.amount).toBeGreaterThan(0)
    expect(book.cost({ kind: "llm", model: id, detail: { kind: "llm", inputTokens: 0, outputTokens: 0, cacheCreation1hInputTokens: -1 } } as never)).toBeNull()
  })
})
