#!/usr/bin/env node
/**
 * Mistral pricing sync — fetches the live model list from
 * `GET https://api.mistral.ai/v1/models` and the public La Plateforme price
 * list (`https://docs.mistral.ai/inference/pricing`), then regenerates
 * `packages/model-catalog/src/llm/mistral-pricing.generated.ts`.
 *
 * Price per model id, first match wins: the public price list (matched on the
 * id, its billing model name, then each alias), then OpenRouter for an id the
 * list does not carry. Every row says which one it came from.
 *
 * The models the Vibe subscription serves are read from Vibe's own catalog
 * (`GET /v1/model-catalog?surface=vibe-code`), plus VIBE_LOCAL_MODELS. A priced model is marked
 * `subscriptionIncluded: ["mistral-vibe"]` when it is one of them (or bills as
 * one), and `mistral-vibe-models.generated.ts` lists them with their list price
 * and their cost relative to VIBE_COST_REFERENCE_ID.
 *
 * Needs MISTRAL_API_KEY. Exits 2 (skip, not a hard failure) when the key
 * isn't set.
 */

import { writeFileSync } from "node:fs"
import { resolve } from "node:path"

const LLM_DIR = resolve(import.meta.dirname, "../../packages/model-catalog/src/llm")
const OUTPUT_PATH = resolve(LLM_DIR, "mistral-pricing.generated.ts")
const VIBE_MODELS_PATH = resolve(LLM_DIR, "mistral-vibe-models.generated.ts")

const PRICING_PAGE_URL = "https://docs.mistral.ai/inference/pricing"

/** Fewer parsed prices than this means the page changed shape, not that Mistral cut its list. */
const MIN_PUBLIC_PRICED_IDS = 10

// Regex to exclude non-chat models
const EXCLUDE_REGEX = /-(embed|moderation|ocr|transcribe|tts|realtime)-/i

/** Models Vibe runs through a local model entry although its own catalog does not list them. */
const VIBE_LOCAL_MODELS = [
  { id: "zai-glm-5-4", label: "GLM 5.4 (Mistral Hosted)", aliases: [], requires: undefined },
]

/** Relative cost is expressed against this model's blended list price (1.0). */
const VIBE_COST_REFERENCE_ID = "mistral-large-4-0"

/** Blended list price per 1M tokens: input and output weighted 3 to 1. */
const blendedPrice = (p) => (3 * p.inputPer1M + p.outputPer1M) / 4

/** Round to 4 decimal places to avoid floating point artifacts */
function round4(num) {
  return Math.round(num * 10000) / 10000
}

async function fetchMistralModels(apiKey) {
  const res = await fetch("https://api.mistral.ai/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
  })
  if (!res.ok) {
    throw new Error(
      `Mistral Models API returned ${res.status} ${res.statusText}`
    )
  }
  const json = await res.json()
  return json.data || []
}

/** Models Vibe offers, from its own catalog (entries with `requires` need a higher plan). */
async function fetchVibeCatalog(apiKey) {
  const res = await fetch("https://api.mistral.ai/v1/model-catalog?surface=vibe-code", {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
  })
  if (!res.ok) {
    throw new Error(`Mistral Vibe model catalog returned ${res.status} ${res.statusText}`)
  }
  const json = await res.json()
  return (json.models ?? []).map((m) => ({
    id: m.id,
    label: m.label ?? m.id,
    aliases: m.aliases ?? [],
    requires: typeof m.requires === "string" ? m.requires : m.requires?.kind,
  }))
}

async function fetchOpenRouterModels() {
  const res = await fetch("https://openrouter.ai/api/v1/models")
  if (!res.ok) {
    throw new Error(
      `OpenRouter Models API returned ${res.status} ${res.statusText}`
    )
  }
  const json = await res.json()
  return json.data || []
}

/**
 * Per-token prices of the public price list, by API model id. The page embeds
 * one record per model (`modelIds`, `pricing` with a direction, a USD price and
 * a unit); only `/M Tokens` rows are kept, so per-minute, per-page and
 * per-character prices never end up as token prices.
 */
async function fetchPublicPricing() {
  const res = await fetch(PRICING_PAGE_URL)
  if (!res.ok) {
    throw new Error(`Mistral pricing page returned ${res.status} ${res.statusText}`)
  }
  const html = (await res.text()).replace(/\\"/g, '"')
  const starts = [...html.matchAll(/"slug":"([^"]+)","version":/g)]
  const byId = {}
  starts.forEach((start, i) => {
    const slice = html.slice(start.index, starts[i + 1]?.index ?? html.length)
    const list = (key) => slice.match(new RegExp(`"${key}":\\[([^\\]]*)\\]`))?.[1] ?? ""
    const ids = (list("modelIds").match(/"([^"]+)"/g) ?? []).map((s) => s.slice(1, -1))
    const prices = {}
    for (const row of list("pricing").matchAll(/\{[^}]*\}/g)) {
      let p
      try {
        p = JSON.parse(row[0])
      } catch {
        continue
      }
      if (p.unit !== "/M Tokens" || typeof p.priceUsd !== "number") continue
      prices[p.direction] = p.priceUsd
    }
    if (prices.input === undefined || prices.output === undefined) return
    const entry = { inputPer1M: prices.input, outputPer1M: prices.output }
    if (prices.inputCached !== undefined && prices.input > 0) {
      entry.cacheReadMultiplier = round4(prices.inputCached / prices.input)
    }
    for (const id of ids) byId[id] = entry
  })
  if (Object.keys(byId).length < MIN_PUBLIC_PRICED_IDS) {
    throw new Error(
      `Only ${Object.keys(byId).length} per-token prices found on ${PRICING_PAGE_URL} (expected at least ${MIN_PUBLIC_PRICED_IDS}); the page layout may have changed`
    )
  }
  return byId
}

/**
 * Try to find OpenRouter pricing for a Mistral model id.
 * Tries in order:
 * 1. "mistralai/" + id
 * 2. "mistralai/" + id with dots replaced by dashes
 * 3. "mistralai/" + id with dashes-between-digits replaced by dots
 */
function findPricing(id, openRouterMap) {
  // Try exact match: mistralai/<id>
  const exactKey = `mistralai/${id}`
  if (openRouterMap[exactKey]) {
    return openRouterMap[exactKey]
  }

  // Try with dots replaced by dashes in the id
  const dashesKey = `mistralai/${id.replace(/\./g, "-")}`
  if (openRouterMap[dashesKey]) {
    return openRouterMap[dashesKey]
  }

  // Try with dashes-between-digits replaced by dots
  // e.g. mistral-medium-3-5 -> mistralai/mistral-medium-3.5
  const dotsKey = `mistralai/${id.replace(/(\d)-(\d)/g, "$1.$2")}`
  if (openRouterMap[dotsKey]) {
    return openRouterMap[dotsKey]
  }

  return null
}

/** The ids a model can be priced under: itself, its billing model name, its aliases. */
function priceCandidates(model) {
  return [model.id, model.billing_model_name, ...(model.aliases ?? [])].filter(Boolean)
}

/** Billing model names of the /v1/models rows that a Vibe catalog entry names (by id or alias). */
function vibeBillingNames(models, vibeModels) {
  const named = new Set(vibeModels.flatMap((v) => [v.id, ...v.aliases]))
  return new Set(
    models.filter((m) => named.has(m.id)).map((m) => m.billing_model_name ?? m.id)
  )
}

async function main() {
  const apiKey = process.env.MISTRAL_API_KEY
  if (!apiKey) {
    console.log(
      "  MISTRAL_API_KEY not set — skipping Mistral pricing sync."
    )
    process.exit(2)
  }

  console.log("→ Fetching Mistral model list…")
  const mistralModels = await fetchMistralModels(apiKey)
  console.log(`  ${mistralModels.length} models received`)

  // Filter: completion_chat capability, not archived, exclude non-chat models
  const chatModels = mistralModels.filter((m) => {
    if (!m.id || m.archived === true) return false
    if (EXCLUDE_REGEX.test(m.id)) return false
    return m.capabilities?.completion_chat === true
  })
  console.log(`  ${chatModels.length} active chat models kept`)

  console.log("→ Fetching the public price list…")
  const publicPricing = await fetchPublicPricing()
  if (Object.keys(publicPricing).length === 0) {
    throw new Error(`No per-token price found on ${PRICING_PAGE_URL}; the page layout may have changed`)
  }
  console.log(`  ${Object.keys(publicPricing).length} model ids with a public token price`)

  console.log("→ Fetching OpenRouter model list…")
  const openRouterModels = await fetchOpenRouterModels()
  console.log(`  ${openRouterModels.length} models received`)

  // Build OpenRouter pricing map for mistralai models
  const openRouterMap = {}
  for (const model of openRouterModels) {
    if (!model.id?.startsWith("mistralai/")) continue
    if (!model.pricing?.prompt || !model.pricing?.completion) continue

    const id = model.id
    const promptPerToken = parseFloat(model.pricing.prompt)
    // OpenRouter prices are in USD per token, so multiply by 1e6 to get per 1M
    const inputPer1M = round4(promptPerToken * 1e6)
    const outputPer1M = round4(parseFloat(model.pricing.completion) * 1e6)
    const entry = { inputPer1M, outputPer1M }
    // Derive cacheReadMultiplier from input_cache_read / prompt ratio (same
    // pattern as sync-anthropic.mjs / sync-google.mjs). OpenRouter's
    // mistralai/* routes carry no input_cache_write field — cacheWriteMultiplier
    // is never derivable from this source.
    if (model.pricing.input_cache_read && promptPerToken > 0) {
      const ratio = parseFloat(model.pricing.input_cache_read) / promptPerToken
      if (Number.isFinite(ratio)) entry.cacheReadMultiplier = round4(ratio)
    }
    openRouterMap[id] = entry
  }
  console.log(`  ${Object.keys(openRouterMap).length} Mistral models with pricing found`)

  console.log("→ Fetching the Vibe model catalog…")
  const catalogModels = await fetchVibeCatalog(apiKey)
  const catalogIds = new Set(catalogModels.map((v) => v.id))
  const vibeModels = [...catalogModels, ...VIBE_LOCAL_MODELS.filter((v) => !catalogIds.has(v.id))]
  console.log(`  ${vibeModels.length} Vibe models`)
  const vibeNames = vibeBillingNames(mistralModels, vibeModels)

  // Price every chat model: public price list first, OpenRouter as the fallback
  const entries = []
  for (const model of chatModels) {
    const candidates = priceCandidates(model)
    const publicId = candidates.find((c) => publicPricing[c])
    let pricing = publicId ? publicPricing[publicId] : null
    let source = "mistral price list"
    if (!pricing) {
      const routeId = candidates.find((c) => findPricing(c, openRouterMap))
      pricing = routeId ? findPricing(routeId, openRouterMap) : null
      source = "openrouter"
    }
    if (pricing) {
      entries.push({
        id: model.id,
        inputPer1M: pricing.inputPer1M,
        outputPer1M: pricing.outputPer1M,
        cacheReadMultiplier: pricing.cacheReadMultiplier,
        vibe: vibeNames.has(model.billing_model_name ?? model.id),
        source,
      })
    } else {
      console.log(`  No pricing found for: ${model.id}`)
    }
  }

  // Sort alphabetically by id
  entries.sort((a, b) => a.id.localeCompare(b.id))

  const date = new Date().toISOString()
  const banner =
    `// GENERATED FILE — do not edit; regenerate with scripts/catalog-sync/sync-mistral.mjs (data: Mistral /v1/models + ${PRICING_PAGE_URL}, OpenRouter for ids the price list lacks, synced ${date})\n` +
    `// Prices are USD per 1M tokens. subscriptionIncluded: the model is served under that subscription's budget, so it adds no per-token cost while the budget lasts.\n\n`

  const body = entries
    .map((e) => {
      const cache = e.cacheReadMultiplier !== undefined ? `, cacheReadMultiplier: ${e.cacheReadMultiplier}` : ""
      const vibe = e.vibe ? `, subscriptionIncluded: ["mistral-vibe"]` : ""
      return `  ${JSON.stringify(e.id)}: { inputPer1M: ${e.inputPer1M}, outputPer1M: ${e.outputPer1M}${cache}, vendor: "mistral", provider: "mistral"${vibe} }, // ${e.source}`
    })
    .join("\n")

  const file = `${banner}export const MISTRAL_GENERATED_PRICING = {\n${body}\n} as const\n`

  writeFileSync(OUTPUT_PATH, file, "utf-8")
  console.log(`✓ Wrote ${OUTPUT_PATH}`)

  const priceById = new Map(entries.map((e) => [e.id, e]))
  const referencePrice = priceById.get(VIBE_COST_REFERENCE_ID)
  const referenceBlend = referencePrice ? blendedPrice(referencePrice) : undefined
  const vibeRows = vibeModels.map((v) => {
    const priced = [v.id, ...v.aliases].map((c) => priceById.get(c)).find(Boolean)
    const fields = [`id: ${JSON.stringify(v.id)}`, `label: ${JSON.stringify(v.label)}`, `aliases: ${JSON.stringify(v.aliases)}`]
    if (v.requires) fields.push(`requires: ${JSON.stringify(v.requires)}`)
    if (priced) {
      fields.push(`listPrice: { inputPer1M: ${priced.inputPer1M}, outputPer1M: ${priced.outputPer1M} }`)
      if (referenceBlend) {
        const relative = round4(blendedPrice(priced) / referenceBlend)
        const tier = relative <= 0.5 ? "low" : relative <= 1.5 ? "medium" : "high"
        fields.push(`relativeCost: ${relative}`, `costTier: ${JSON.stringify(tier)}`)
      }
    }
    return `  { ${fields.join(", ")} },`
  })
  const vibeFile = `// GENERATED FILE — do not edit; regenerate with scripts/catalog-sync/sync-mistral.mjs (data: Mistral GET /v1/model-catalog?surface=vibe-code + the prices of mistral-pricing.generated.ts, synced ${date})

export interface MistralVibeModel {
  id: string
  label: string
  /** Other ids the model answers to. */
  aliases: readonly string[]
  /** Set when the model needs a higher subscription plan than the key's. */
  requires?: string
  /** USD per 1M tokens; absent when the model has no per-token list price. */
  listPrice?: { inputPer1M: number; outputPer1M: number }
  /** Blended list price (input 3 : output 1) over that of ${VIBE_COST_REFERENCE_ID} (1.0). */
  relativeCost?: number
  /** low: at most 0.5, medium: at most 1.5, high: above. */
  costTier?: "low" | "medium" | "high"
}

export const MISTRAL_VIBE_MODELS: readonly MistralVibeModel[] = [
${vibeRows.join("\n")}
]
`
  writeFileSync(VIBE_MODELS_PATH, vibeFile, "utf-8")
  console.log(`✓ Wrote ${VIBE_MODELS_PATH}`)
  console.log(`  ${entries.length} models with pricing written`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
