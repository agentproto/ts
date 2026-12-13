/**
 * Mistral rows: the public La Plateforme list price, the id aliases priced as
 * the model they bill as, and the subscription marker on the models the Vibe
 * budget covers.
 */
import { describe, expect, it } from "vitest"
import { LLM_PRICING_CATALOG, type LLMPricing } from "../llm/catalog.js"
import { MISTRAL_VIBE_MODELS } from "../llm/mistral-vibe-models.generated.js"

const row = (id: string): LLMPricing | undefined =>
  (LLM_PRICING_CATALOG as Record<string, LLMPricing>)[id]

describe("Mistral pricing rows", () => {
  it("prices the current flagship at the public list price, aliases included", () => {
    for (const id of ["mistral-large-4-0", "mistral-large-4", "mistral-large-latest"]) {
      expect(row(id)).toMatchObject({ inputPer1M: 0.7, outputPer1M: 2.1 })
    }
  })

  it("prices third-party models served by Mistral", () => {
    expect(row("zai-glm-5-3")).toMatchObject({ inputPer1M: 1.4, outputPer1M: 4.4 })
    expect(row("zai-glm-5-3-flash")).toMatchObject({ inputPer1M: 0.15, outputPer1M: 0.5 })
    expect(row("deepseek-v4-1-flash-1017")).toMatchObject({ inputPer1M: 0.3, outputPer1M: 1.2 })
  })

  it("marks the models the Vibe budget covers, and only those", () => {
    for (const id of ["mistral-large-4-0", "zai-glm-5-3", "zai-glm-5-3-flash", "mistral-medium-latest", "mistral-vibe-cli-latest"]) {
      expect(row(id)?.subscriptionIncluded).toEqual(["mistral-vibe"])
    }
    expect(row("ministral-8b-latest")?.subscriptionIncluded).toBeUndefined()
    expect(row("codestral-latest")?.subscriptionIncluded).toBeUndefined()
  })

  it("keeps no row for the retired Devstral ids", () => {
    expect(row("devstral-latest")).toBeUndefined()
    expect(row("devstral-medium-latest")).toBeUndefined()
  })
})

describe("Mistral Vibe models", () => {
  const byId = (id: string) => MISTRAL_VIBE_MODELS.find((m) => m.id === id)

  it("lists the models Vibe runs, not every served model", () => {
    expect(byId("zai-glm-5-3")).toBeDefined()
    expect(byId("zai-glm-5-3-flash")).toBeDefined()
    expect(byId("zai-glm-5-4")).toBeDefined()
    expect(byId("mistral-ocr-latest")).toBeUndefined()
  })

  it("states each model's cost against Mistral Large 4", () => {
    expect(byId("mistral-large-4-0")?.relativeCost).toBe(1)
    expect(byId("zai-glm-5-3")?.costTier).toBe("high")
    expect(byId("zai-glm-5-3-flash")?.costTier).toBe("low")
    expect(byId("zai-glm-5-3")!.relativeCost!).toBeGreaterThan(byId("zai-glm-5-3-flash")!.relativeCost! * 5)
  })

  it("states GLM 5.4's cost against GLM 5.3 and its flash version", () => {
    const glm54 = byId("zai-glm-5-4")!.relativeCost!
    expect(glm54).toBe(byId("zai-glm-5-3")!.relativeCost)
    expect(glm54 / byId("zai-glm-5-3-flash")!.relativeCost!).toBeGreaterThan(8)
  })

  it("marks every listed model as included in the subscription", () => {
    for (const m of MISTRAL_VIBE_MODELS) {
      const priced = row(m.id) ?? m.aliases.map(row).find(Boolean)
      if (priced) expect(priced.subscriptionIncluded).toEqual(["mistral-vibe"])
    }
  })
})
