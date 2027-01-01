import { describe, expect, it } from "vitest"

import { llmProviderCost } from "../llm/catalog.js"
import { OPENROUTER_ROUTES } from "../llm/openrouter-routes.generated.js"
import {
  LlmPricingEndpointSchema,
  LlmPricingSchema,
  LlmPricingSurchargeSchema,
} from "../schema/llm.js"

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

describe("OpenRouter non-token charge metadata", () => {
  it("round-trips every surcharge row through the public pricing schema", () => {
    const surcharges = [
      { kind: "web_search_per_request", usd: 0.005 },
      { kind: "per_request", usd: 0.0001 },
      { kind: "image", usd: 0.0000004 },
      { kind: "audio" },
      { kind: "unknown", key: "multi_agent" },
      { kind: "unknown", key: "image_output", usd: 0.000002 },
    ] as const
    const parsed = LlmPricingSchema.parse({
      inputPer1M: 1,
      outputPer1M: 2,
      creditInputPer1M: 1,
      creditOutputPer1M: 2,
      surcharges,
    })
    // Not stripped: the zod mirror carries the field the TS type declares.
    expect(parsed.surcharges).toEqual(surcharges)
  })

  it("rejects a charge whose kind or amount no consumer can bill", () => {
    expect(
      LlmPricingSurchargeSchema.safeParse({ kind: "per_request", usd: -1 }).success
    ).toBe(false)
    expect(LlmPricingSurchargeSchema.safeParse({ kind: "mystery" }).success).toBe(false)
  })
})

describe("per-host rows carry the date they last changed", () => {
  it("stamps every route with a per-host panel", () => {
    const withEndpoints = Object.entries(OPENROUTER_ROUTES).filter(
      ([, row]) => (row.endpoints?.length ?? 0) > 0
    )
    expect(withEndpoints.length).toBeGreaterThan(0)
    for (const [id, row] of withEndpoints) {
      // A route whose panel is published MUST carry its date: an absent one
      // would read as "age unknown" and hide a stale snapshot.
      expect(row.endpointsAsOf, id).toBeTypeOf("string")
      expect(row.endpointsAsOf, id).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(LlmPricingSchema.safeParse({ ...row, creditInputPer1M: 0, creditOutputPer1M: 0 }).success, id).toBe(true)
    }
  })
})
