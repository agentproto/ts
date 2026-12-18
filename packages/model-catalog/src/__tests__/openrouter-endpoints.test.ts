import { describe, expect, it } from "vitest"

import { llmProviderCost } from "../llm/catalog.js"
import { OPENROUTER_ROUTES } from "../llm/openrouter-routes.generated.js"
import { LlmPricingEndpointSchema, LlmPricingSchema } from "../schema/llm.js"

describe("OpenRouter per-host endpoint metadata", () => {
  it("is additive: legacy flat pricing stays intact while endpoints carry per-host data", () => {
    const found = Object.entries(OPENROUTER_ROUTES).find(
      ([, row]) => (row.endpoints?.length ?? 0) > 0
    )
    expect(found, "a generated route with endpoints").toBeDefined()
    const [id, row] = found!

    expect(row.inputPer1M).toBeTypeOf("number")
    expect(row.outputPer1M).toBeTypeOf("number")
    expect(row.vendor).toBeTypeOf("string")
    expect(row.provider).toBe("openrouter")

    for (const endpoint of row.endpoints!) {
      expect(endpoint.providerName.length, id).toBeGreaterThan(0)
      expect(endpoint.inputPer1M, id).toBeGreaterThanOrEqual(0)
      expect(endpoint.outputPer1M, id).toBeGreaterThanOrEqual(0)
      expect(typeof endpoint.available, id).toBe("boolean")
      expect(LlmPricingEndpointSchema.safeParse(endpoint).success, id).toBe(true)
    }

    // Existing cost consumers read only the flat fields and keep working.
    const M = 1_000_000
    const cost = llmProviderCost(row, { inputTokens: M, outputTokens: M })
    expect(cost.productionCost).toBeCloseTo(row.inputPer1M + row.outputPer1M, 9)

    const parsed = LlmPricingSchema.safeParse({
      inputPer1M: row.inputPer1M,
      outputPer1M: row.outputPer1M,
      creditInputPer1M: row.inputPer1M,
      creditOutputPer1M: row.outputPer1M,
      ...(row.cacheReadMultiplier !== undefined
        ? { cacheReadMultiplier: row.cacheReadMultiplier }
        : {}),
      endpoints: row.endpoints,
    })
    expect(parsed.success).toBe(true)
  })
})
