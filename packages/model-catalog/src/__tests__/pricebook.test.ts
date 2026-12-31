import { loadBillingManifest } from "@agentproto/billing/manifest"
import { createPricer, type PriceBook } from "@agentproto/billing/spend"
import { describe, expect, it, vi } from "vitest"
import { calculateCost } from "../cost/index.js"
import { llmProviderCost, resolvePricing } from "../llm/index.js"
import { OPENCODE_ZEN_ROUTES } from "../llm/opencode-zen-routes.generated.js"
import { REQUESTY_ROUTES } from "../llm/requesty-routes.generated.js"
import { HUGGINGFACE_ROUTES } from "../llm/huggingface-routes.generated.js"
import { createModelCatalogPriceBook } from "../pricebook/index.js"
import { getModel, listModels } from "../registry/index.js"
import { clearCustomRoutes, registerCustomRoute, resolveLlmModelRoute } from "../route-identity/index.js"

const book = createModelCatalogPriceBook()
const ev = (over: Record<string, unknown> = {}) => ({ kind: "image", key: "k", accountId: "a", ...over }) as Parameters<typeof book.cost>[0]

describe("the whole catalog: the book quotes exactly what the cost dispatcher says the provider charges", () => {
  it("every image model, per output", () => {
    const models = listModels({ kind: "image" })
    expect(models.length).toBeGreaterThan(0)
    for (const m of models) {
      if (m.kind !== "image") continue
      expect(book.cost(ev({ model: m.id }))).toEqual({ amount: m.def.pricing.baseCost, currency: "USD" })
      expect(book.cost(ev({ model: m.id, units: 3 }))?.amount).toBeCloseTo(m.def.pricing.baseCost * 3, 12)
      expect(book.cost(ev({ model: m.id, units: 3 }))?.amount).toBeCloseTo(calculateCost(m.id, { kind: "image", numOutputs: 3 }).baseCostUsd, 12)
    }
  })
  it("every audio model, per its own billing unit", () => {
    const models = listModels({ kind: "audio" })
    expect(models.length).toBeGreaterThan(0)
    for (const m of models) {
      if (m.kind !== "audio") continue
      const unit = /char/.test(m.def.pricing.billingUnit as string) ? "characters" : "seconds"
      const usage = unit === "characters" ? ({ kind: "audio", characters: 4000 } as const) : ({ kind: "audio", seconds: 90 } as const)
      expect(book.cost(ev({ kind: "audio", model: m.id, units: unit === "characters" ? 4000 : 90 }))?.amount).toBeCloseTo(calculateCost(m.id, usage).baseCostUsd, 12)
    }
  })
  it("every video model: without multipliers per clip; with multipliers only when the usage says them", () => {
    const models = listModels({ kind: "video" })
    expect(models.length).toBeGreaterThan(0)
    for (const m of models) {
      if (m.kind !== "video") continue
      const hasMultipliers = Object.values(m.def.pricing.multipliers ?? {}).some(v => v && Object.keys(v).length > 0)
      const quote = book.cost(ev({ kind: "video", model: m.id, units: 2 }))
      if (hasMultipliers) expect(quote).toBeNull()
      else expect(quote?.amount).toBeCloseTo(m.def.pricing.baseCost * 2, 12)
      // With a detail that names a value of every multiplier table the model declares, the dispatcher's own variant maths applies.
      const first = (t?: Record<string, unknown>) => (t && Object.keys(t).length > 0 ? Object.keys(t)[0] : undefined)
      const mult = m.def.pricing.multipliers
      const usage = { kind: "video", resolution: first(mult?.resolution), duration: Number(first(mult?.duration)) || undefined, mode: first(mult?.mode) } as const
      expect(book.cost(ev({ kind: "video", model: m.id, detail: usage }))?.amount).toBeCloseTo(calculateCost(m.id, usage).baseCostUsd, 12)
    }
  })
  it("every priced LLM, from its token counts; a variable-priced route's 0/0 placeholders are refused", () => {
    const models = listModels({ kind: "llm" })
    expect(models.length).toBeGreaterThan(0)
    let priced = 0
    let variable = 0
    for (const m of models) {
      if (m.kind !== "llm" || !m.pricing) continue
      const usage = { kind: "llm", inputTokens: 1000, outputTokens: 500, cacheReadInputTokens: 200, cacheCreationInputTokens: 100 } as const
      const quote = book.cost(ev({ kind: "llm", model: m.id, detail: usage }))
      if (m.pricing.variablePricing === true) {
        // A variable-priced router stores 0/0 placeholders: never a price, never a credit.
        variable++
        expect(quote, m.id).toBeNull()
        continue
      }
      expect(m.pricing.inputPer1M, m.id).toBeGreaterThanOrEqual(0)
      expect(m.pricing.outputPer1M, m.id).toBeGreaterThanOrEqual(0)
      priced++
      expect(quote, m.id).not.toBeNull()
      expect(quote?.amount).toBeCloseTo(calculateCost(m.id, usage).baseCostUsd, 12)
      // An independent oracle for the plain case: tokens x the row's per-million prices (below any prompt-length tier).
      const plain = book.cost(ev({ kind: "llm", model: m.id, detail: { kind: "llm", inputTokens: 1000, outputTokens: 1000 } }))
      // The effective row (a promo can switch rates on a date), not the raw catalog row.
      const eff = resolvePricing(m.id)
      expect(eff).toBeDefined()
      expect(plain?.amount).toBeCloseTo((1000 / 1e6) * ((eff?.inputPer1M ?? 0) + (eff?.outputPer1M ?? 0)), 12)
    }
    expect(priced).toBeGreaterThan(0)
    expect(variable).toBeGreaterThan(0)
  })
})

describe("fail closed", () => {
  it("no model, an unknown model, or a model the event has no quantity for: null, never 0", () => {
    expect(book.cost(ev({ model: undefined }))).toBeNull()
    expect(book.cost(ev({ model: "no-such-model-xyz" }))).toBeNull()
    expect(book.cost(ev({ kind: "llm", model: "no-such-model-xyz", detail: { kind: "llm", inputTokens: 10, outputTokens: 10 } }))).toBeNull()
  })
  it("an LLM event with only `units` has no token split to price: null", () => {
    const llm = listModels({ kind: "llm" }).find(m => m.kind === "llm" && m.pricing)
    expect(llm).toBeDefined()
    expect(book.cost(ev({ kind: "llm", model: llm?.id, units: 5000 }))).toBeNull()
  })
  it("an LLM with no pricing row is refused by default and priced at the catalog default rate only when asked", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const unpriced = { kind: "llm", model: "no-such-model-xyz", detail: { kind: "llm", inputTokens: 1_000_000, outputTokens: 0 } } as const
    expect(book.cost(ev(unpriced))).toBeNull()
    expect(createModelCatalogPriceBook({ unpricedLlm: "default-rate" }).cost(ev(unpriced))?.amount).toBeGreaterThan(0)
    warn.mockRestore()
  })
  it("a variable-priced route is refused by default and only priced at the default rate when explicitly asked", () => {
    const route = listModels({ kind: "llm" }).find(m => m.kind === "llm" && m.pricing?.variablePricing === true)
    expect(route).toBeDefined()
    const usage = { kind: "llm", inputTokens: 1_000_000, outputTokens: 0 } as const
    const event = ev({ kind: "llm", model: route?.id, detail: usage })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(book.cost(event)).toBeNull()
      const fallback = createModelCatalogPriceBook({ unpricedLlm: "default-rate" }).cost(event)
      expect(fallback?.amount).toBeGreaterThan(0)
      expect(warn.mock.calls.some(([msg]) => String(msg).includes("variable pricing"))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })
  it("a negative or non-finite quantity is refused", () => {
    const id = (listModels({ kind: "image" })[0] as { id: string }).id
    expect(book.cost(ev({ model: id, units: -1 }))).toBeNull()
    expect(book.cost(ev({ model: id, units: Number.NaN }))).toBeNull()
  })
  it("a voice id needs an explicit unit; with one it prices through the provider's default audio model", () => {
    const voice = listModels({ kind: "voice" }).find(m => {
      try {
        calculateCost(m.id, { kind: "audio", characters: 1000 })
        return true
      } catch {
        return false
      }
    })
    if (!voice) return
    expect(book.cost(ev({ kind: "audio", model: voice.id, units: 1000 }))).toBeNull()
    expect(book.cost(ev({ kind: "audio", model: voice.id, op: "characters", units: 1000 }))?.amount).toBeCloseTo(calculateCost(voice.id, { kind: "audio", characters: 1000 }).baseCostUsd, 12)
  })
  it("a usage of the wrong kind for the model, or one that is not a usage at all, is not a price", () => {
    const img = (listModels({ kind: "image" })[0] as { id: string }).id
    expect(book.cost(ev({ model: img, detail: { kind: "audio", seconds: 1 } }))).toBeNull()
    expect(book.cost(ev({ model: img, detail: { kind: "image", numOutputs: -2 } }))).toBeNull()
    expect(book.cost(ev({ model: img, detail: "not a usage" }))).toBeNull()
    expect(book.cost(ev({ model: img, detail: { kind: "llm", inputTokens: "many", outputTokens: 1 } }))).toBeNull()
  })
  it("a video detail must name every multiplier the model declares; an audio needs a positive quantity", () => {
    const withMult = listModels({ kind: "video" }).find(m => m.kind === "video" && Object.values(m.def.pricing.multipliers ?? {}).some(v => v && Object.keys(v).length > 0))
    if (withMult && withMult.kind === "video") {
      expect(book.cost(ev({ kind: "video", model: withMult.id, detail: { kind: "video" } }))).toBeNull()
      expect(book.cost(ev({ kind: "video", model: withMult.id, detail: { kind: "video", resolution: "no-such-res", duration: 1, mode: "x" } }))).toBeNull()
    }
    const aud = listModels({ kind: "audio" })[0] as { id: string }
    expect(book.cost(ev({ kind: "audio", model: aud.id, detail: { kind: "audio" } }))).toBeNull()
    expect(book.cost(ev({ kind: "audio", model: aud.id, detail: { kind: "audio", seconds: 0 } }))).toBeNull()
    expect(book.cost(ev({ kind: "audio", model: aud.id, units: 0 }))).toBeNull()
    // The other, unbilled dimension does not stand in for the billed one.
    for (const m of listModels({ kind: "audio" })) {
      if (m.kind !== "audio") continue
      const byChars = /char/.test(m.def.pricing.billingUnit as string)
      const wrong = byChars ? { kind: "audio", characters: 0, seconds: 5 } : { kind: "audio", characters: 100, seconds: 0 }
      expect(book.cost(ev({ kind: "audio", model: m.id, detail: wrong })), m.id).toBeNull()
    }
  })
  it("zero outputs or clips are not a quote", () => {
    const img = (listModels({ kind: "image" })[0] as { id: string }).id
    expect(book.cost(ev({ model: img, units: 0 }))).toBeNull()
  })
})

describe("it plugs into the billing pricer as the `catalog` cost source", () => {
  const manifest = loadBillingManifest(
    `---
schema: billing/v1
name: price-book-test
title: Price book test
version: 0.1.0
assets:
  - { ref: aip://49/USD }
  - ref: PB_CREDITS
    name: Credits
    symbol: PBC
    decimals: 2
    standard: internal
    ruleSet: { settleOut: false, spendableOn: ["*"], convertEdges: [], transfer: none }
primaryAsset: PB_CREDITS
anchor: { currency: USD, creditsPerUnit: 100 }
accounts: { kinds: [user], hierarchy: { maxDepth: 0, funding: [] } }
payer: { strategy: self, owner: [userId] }
rails: []
---
`,
    { strategies: [] },
  )
  const priceBook: PriceBook = book // the structural fit is checked by the compiler
  const pricer = createPricer({
    manifest,
    priceBook,
    usage: { categories: [{ id: "image", match: { kind: "image" }, cost: { source: "catalog" }, margin: 1.5 }, { id: "llm", match: { kind: "llm" }, cost: { source: "catalog" }, margin: 2 }] },
  })
  it("price = ceil(provider cost x 100 credits per USD x margin x 100 minor)", () => {
    const m = listModels({ kind: "image" }).find(x => x.kind === "image" && x.def.pricing.baseCost > 0)
    if (!m || m.kind !== "image") throw new Error("no priced image model")
    const r = pricer.price({ kind: "image", model: m.id, key: "k", accountId: "a" })
    expect(r.minor).toBe(Math.ceil(m.def.pricing.baseCost * 100 * 1.5 * 100 - 1e-9))
    expect(r.categoryId).toBe("image")
  })
  it("an unknown model is an UnpricedUsageError, not a free action", () => {
    expect(() => pricer.price({ kind: "image", model: "no-such-model-xyz", key: "k", accountId: "a" })).toThrow(/no cost/)
  })
  it("an LLM event carries its token counts in `detail` and keeps its category", () => {
    const m = listModels({ kind: "llm" }).find(x => x.kind === "llm" && x.pricing && getModel(x.id))
    if (!m) throw new Error("no priced llm")
    const usage = { kind: "llm", inputTokens: 2000, outputTokens: 1000 } as const
    const r = pricer.price({ kind: "llm", model: m.id, key: "k", accountId: "a", detail: usage })
    expect(r.minor).toBe(Math.ceil(calculateCost(m.id, usage).baseCostUsd * 100 * 2 * 100 - 1e-9))
  })
})

describe("LLM lookup is exact by default", () => {
  const usage = { kind: "llm", inputTokens: 1000, outputTokens: 500 } as const
  const fuzzyIds = ["my-gpt-4o", "opencode/gpt-5.4"]
  const quote = (pricing: Parameters<typeof llmProviderCost>[0]) =>
    llmProviderCost(pricing, { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }).productionCost

  it("the underlying pricing resolver still has a substring fallback", () => {
    for (const id of fuzzyIds) {
      expect(resolvePricing(id), id).toBeDefined()
      expect(createModelCatalogPriceBook({ allowFuzzyLlm: true }).cost(ev({ kind: "llm", model: id, detail: usage })), id).not.toBeNull()
    }
  })

  it("the book refuses an id that only matches another row by substring", () => {
    expect(book.cost(ev({ kind: "llm", model: "my-gpt-4o", detail: usage }))).toBeNull()
    expect(book.cost(ev({ kind: "llm", model: "openai/my-gpt-4o", detail: usage }))).toBeNull()
  })

  it("prices canonical route refs from their own route table instead of a substring fallback", () => {
    const zen = OPENCODE_ZEN_ROUTES["opencode/gpt-5.4"]
    expect(zen).toBeDefined()
    const zenRoute = resolveLlmModelRoute("opencode/gpt-5.4")
    expect(zenRoute?.pricing.provider).toBe("opencode")
    expect(book.cost(ev({ kind: "llm", model: "opencode/gpt-5.4", detail: usage }))?.amount).toBeCloseTo(
      quote(zen!),
      12,
    )

    const requestyEntry = Object.entries(REQUESTY_ROUTES).find(([key]) => /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(key))
    expect(requestyEntry).toBeDefined()
    const requestyRef = `${requestyEntry![0]}@requesty`
    const requesty = resolveLlmModelRoute(requestyRef)
    expect(requesty).toBeDefined()
    expect(book.cost(ev({ kind: "llm", model: requestyRef, detail: usage }))?.amount).toBeCloseTo(
      quote(requesty!.pricing),
      12,
    )

    const hfKey = Object.keys(HUGGINGFACE_ROUTES).find(key => resolveLlmModelRoute(`${key}@huggingface`) !== undefined)
    expect(hfKey).toBeDefined()
    const hfRef = `${hfKey}@huggingface`
    const hf = resolveLlmModelRoute(hfRef)
    expect(hf).toBeDefined()
    expect(book.cost(ev({ kind: "llm", model: hfRef, detail: usage }))?.amount).toBeCloseTo(
      quote(hf!.pricing),
      12,
    )
  })

  it("an exact row and an exact alias still price", () => {
    const row = resolvePricing("gpt-4o")
    expect(row).toBeDefined()
    expect(book.cost(ev({ kind: "llm", model: "gpt-4o", detail: usage }))?.amount).toBeCloseTo(
      (1000 / 1e6) * (row?.inputPer1M ?? 0) + (500 / 1e6) * (row?.outputPer1M ?? 0),
      12,
    )
    expect(book.cost(ev({ kind: "llm", model: "openai/gpt-5.4", detail: usage }))).not.toBeNull()
  })

  it("does not accept a custom route's DEFAULT_PRICING fallback as a real price", () => {
    registerCustomRoute("acme-proxy", { flavor: "openai" })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const ref = "acme/local-model@acme-proxy"
      const route = resolveLlmModelRoute(ref)
      expect(route?.pricingFallback).toBe(true)
      expect(book.cost(ev({ kind: "llm", model: ref, detail: usage }))).toBeNull()
      expect(
        createModelCatalogPriceBook({ unpricedLlm: "default-rate" }).cost(
          ev({ kind: "llm", model: ref, detail: usage }),
        )?.amount,
      ).toBeGreaterThan(0)

      registerCustomRoute("acme-priced", { pricing: { inputPer1M: 2, outputPer1M: 3 } })
      const pricedRef = "acme/local-model@acme-priced"
      expect(resolveLlmModelRoute(pricedRef)?.pricingFallback).toBeUndefined()
      expect(book.cost(ev({ kind: "llm", model: pricedRef, detail: usage }))?.amount).toBeCloseTo(
        (1000 / 1e6) * 2 + (500 / 1e6) * 3,
        12,
      )
    } finally {
      warn.mockRestore()
      clearCustomRoutes()
    }
  })

  it("the explicit fuzzy option restores the old substring pricing", () => {
    const fuzzy = createModelCatalogPriceBook({ allowFuzzyLlm: true })
    for (const id of fuzzyIds) {
      const row = resolvePricing(id)!
      expect(fuzzy.cost(ev({ kind: "llm", model: id, detail: usage }))?.amount, id).toBeCloseTo(
        (1000 / 1e6) * row.inputPer1M + (500 / 1e6) * row.outputPer1M,
        12,
      )
    }
  })

  it("unpricedLlm: default-rate uses the catalog default, not another row's substring price", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const defaultRate = createModelCatalogPriceBook({ unpricedLlm: "default-rate" })
      const expected = (1000 / 1e6) * 0.15 + (500 / 1e6) * 0.6
      expect(defaultRate.cost(ev({ kind: "llm", model: "my-gpt-4o", detail: usage }))?.amount).toBeCloseTo(expected, 12)
    } finally {
      warn.mockRestore()
    }
  })
})
