#!/usr/bin/env node
/**
 * Anthropic pricing sync — fetches live model list from
 * `GET https://api.anthropic.com/v1/models?limit=1000` (if ANTHROPIC_API_KEY
 * is set), or falls back to the committed live snapshot
 * packages/catalog-sync/snapshots/llm-anthropic.json (refreshed by
 * `catalog-sync generate --refresh` earlier in the same weekly job), and
 * OpenRouter pricing for each.
 * Regenerates `packages/model-catalog/src/llm/anthropic-pricing.generated.ts`.
 *
 * Emits native Anthropic ids with DASHES (e.g. `claude-opus-4-6`), not
 * OpenRouter dotted variants. Excludes :batch and -fast variants (they are
 * OpenRouter synthetic constructs, not real Anthropic model ids).
 *
 * cacheReadMultiplier and cacheWriteMultiplier are derived per model from
 * OpenRouter's input_cache_read / input_cache_write fields (ratio to base
 * prompt price), following the same pattern as sync-google.mjs.
 *
 * `tiers` (prompt-length pricing — Claude Haiku 5.5 is billed 5x for prompts
 * over 100k tokens) come from OpenRouter's `pricing.overrides`
 * (`min_prompt_tokens`), parsed by the shared
 * packages/catalog-sync/src/sources/openrouter-prompt-tiers.mjs.
 *
 * PRICES come first from Anthropic's own pricing page
 * (platform.claude.com/docs/en/about-claude/pricing.md, no key needed),
 * parsed by packages/catalog-sync/src/sources/anthropic-pricing-page.mjs:
 * base, cache-hit and 5m cache-write rates and prompt-length tiers, all
 * first-party. OpenRouter is the per-row fallback for an id the page doesn't
 * list, and the whole-file fallback when the page is unreachable or parses
 * into something `checkAnthropicPricingUsable` rejects. Each row records
 * which one priced it in `priceSource`.
 */

import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"

import {
  promptLengthTiers,
  serializeTiers,
} from "../../packages/catalog-sync/src/sources/openrouter-prompt-tiers.mjs"
import {
  checkAnthropicPricingUsable,
  parseAnthropicPricingPage,
} from "../../packages/catalog-sync/src/sources/anthropic-pricing-page.mjs"

const ANTHROPIC_PRICING_URL = "https://platform.claude.com/docs/en/about-claude/pricing.md"

/** Anthropic's own prices — `{ prices, reason }`, `prices` null if unusable. */
async function fetchAnthropicPricing() {
  try {
    const res = await fetch(ANTHROPIC_PRICING_URL, {
      headers: { Accept: "text/markdown, text/plain;q=0.9, */*;q=0.1" },
    })
    if (!res.ok) return { prices: null, reason: `pricing page returned ${res.status} ${res.statusText}` }
    const prices = parseAnthropicPricingPage(await res.text())
    const problem = checkAnthropicPricingUsable(prices)
    return problem ? { prices: null, reason: problem } : { prices, reason: null }
  } catch (err) {
    return { prices: null, reason: `pricing page fetch failed: ${err.message}` }
  }
}

const OUTPUT_PATH = resolve(
  import.meta.dirname,
  "../../packages/model-catalog/src/llm/anthropic-pricing.generated.ts"
)

const SNAPSHOT_PATH = resolve(
  import.meta.dirname,
  "../../packages/catalog-sync/snapshots/llm-anthropic.json"
)

// Fallback id list: the committed api.anthropic.com/v1/models snapshot, read
// at run time. This used to be a hand-maintained array, and since the live
// fetch below was failing (no `anthropic-version` header → 400) every weekly
// sync fell back to it: claude-opus-5-5 / claude-fable-5-1 / claude-sonnet-5-5
// reached the snapshot and context-windows but never the native pricing list.
// OpenRouter :batch and -fast variants are NOT real Anthropic ids and are
// never emitted.
function readSnapshotModels() {
  const json = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf-8"))
  return json.data || []
}

function round6(n) {
  return Math.round(n * 1_000_000) / 1_000_000
}

async function fetchAnthropicModels(apiKey) {
  const res = await fetch("https://api.anthropic.com/v1/models?limit=1000", {
    headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
  })
  if (!res.ok) {
    throw new Error(
      `Anthropic Models API returned ${res.status} ${res.statusText}`
    )
  }
  const json = await res.json()
  return json.data || []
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
 * Resolve an OpenRouter model entry for a native Anthropic model id.
 * The native id uses DASHES (e.g. `claude-opus-4-6`). OpenRouter uses
 * the prefix "anthropic/" with DOTS (e.g. `anthropic/claude-opus-4.6`).
 *
 * Strategies, in order:
 * 1. Exact: "anthropic/" + id
 * 2. Dots→dashes (already dashes, skips)
 * 3. Dashes-between-digits→dots (e.g. `claude-opus-4-6` → `anthropic/claude-opus-4.6`)
 * 4. Strip date suffix -YYYYMMDD, retry 1-3
 */
function resolveOpenRouterEntry(id, openRouterMap) {
  // Strategy 1: exact match
  const exactKey = `anthropic/${id}`
  if (openRouterMap[exactKey]) {
    return openRouterMap[exactKey]
  }

  // Strategy 2: dots replaced by dashes in the id (no-op for dashes-only ids)
  const dashesKey = `anthropic/${id.replace(/\./g, "-")}`
  if (openRouterMap[dashesKey]) {
    return openRouterMap[dashesKey]
  }

  // Strategy 3: dashes-between-digits replaced by dots
  const dotsKey = `anthropic/${id.replace(/(\d)-(\d)/g, "$1.$2")}`
  if (openRouterMap[dotsKey]) {
    return openRouterMap[dotsKey]
  }

  // Strategy 4: strip -YYYYMMDD date suffix, retry strategies 1-3
  const stripped = id.replace(/-\d{8}$/, "")
  if (stripped !== id) {
    const exactStripped = `anthropic/${stripped}`
    if (openRouterMap[exactStripped]) {
      return openRouterMap[exactStripped]
    }
    const dashesStripped = `anthropic/${stripped.replace(/\./g, "-")}`
    if (openRouterMap[dashesStripped]) {
      return openRouterMap[dashesStripped]
    }
    const dotsStripped = `anthropic/${stripped.replace(/(\d)-(\d)/g, "$1.$2")}`
    if (openRouterMap[dotsStripped]) {
      return openRouterMap[dotsStripped]
    }
  }

  return null
}

async function main() {
  const apiKey = process.env.ANTHROPIC_API_KEY
  let anthropicIds = readSnapshotModels()
    .filter((m) => !m.archived)
    .map((m) => ({ id: m.id }))
  let idSource = ""

  if (apiKey) {
    try {
      console.log("→ Fetching Anthropic model list (live)…")
      const liveModels = await fetchAnthropicModels(apiKey)
      console.log(`  ${liveModels.length} models received from Anthropic API`)
      if (liveModels.length > 0) {
        anthropicIds = liveModels
          .filter((m) => !m.archived)
          .map((m) => ({ id: m.id }))
        idSource = "live api.anthropic.com/v1/models"
      }
    } catch (err) {
      console.log(`  Anthropic API failed: ${err.message} — using committed snapshot`)
      idSource = "llm-anthropic.json snapshot (ANTHROPIC_API_KEY fetch failed)"
    }
  }

  if (!idSource) {
    idSource = "llm-anthropic.json snapshot (ANTHROPIC_API_KEY unavailable)"
  }

  console.log(`  ${anthropicIds.length} model ids from ${idSource}`)

  console.log("→ Fetching OpenRouter model list for pricing…")
  const openRouterModels = await fetchOpenRouterModels()
  console.log(`  ${openRouterModels.length} models received`)

  // Build OpenRouter lookup map for anthropic models with full pricing data
  const openRouterMap = {}
  for (const model of openRouterModels) {
    if (!model.id?.startsWith("anthropic/")) continue
    if (!model.pricing?.prompt || !model.pricing?.completion) continue

    const id = model.id
    const promptPerToken = parseFloat(model.pricing.prompt)
    const completionPerToken = parseFloat(model.pricing.completion)
    const inputPer1M = round6(promptPerToken * 1_000_000)
    const outputPer1M = round6(completionPerToken * 1_000_000)

    // Store raw per-token prices for cache multiplier derivation
    openRouterMap[id] = {
      inputPer1M,
      outputPer1M,
      promptPerToken,
      inputCacheRead: model.pricing.input_cache_read
        ? parseFloat(model.pricing.input_cache_read)
        : undefined,
      inputCacheWrite: model.pricing.input_cache_write
        ? parseFloat(model.pricing.input_cache_write)
        : undefined,
      inputCacheWrite1h: model.pricing.input_cache_write_1h
        ? parseFloat(model.pricing.input_cache_write_1h)
        : undefined,
      tiers: promptLengthTiers(model.pricing),
    }
  }
  console.log(`  ${Object.keys(openRouterMap).length} Anthropic models with pricing found in OpenRouter`)

  // Match native Anthropic model ids with OpenRouter pricing.
  // Output uses native Anthropic ids (DASHES), NOT OpenRouter dotted ids.
  console.log("→ Fetching Anthropic's own pricing page…")
  const { prices: officialPrices, reason: officialProblem } = await fetchAnthropicPricing()
  if (officialPrices) console.log(`  ${officialPrices.size} priced rows parsed`)
  else console.warn(`  ⚠ official pricing unusable (${officialProblem}) — every price from OpenRouter`)

  const entries = []
  for (const model of anthropicIds) {
    if (!model.id) continue
    // The page lists marketing names → bare ids; a dated id is its bare model.
    const official =
      officialPrices?.get(model.id) ?? officialPrices?.get(model.id.replace(/-\d{8}$/, ""))
    if (official) {
      entries.push({ id: model.id, ...official, priceSource: "anthropic" })
      continue
    }
    const orEntry = resolveOpenRouterEntry(model.id, openRouterMap)
    if (orEntry) {
      const entry = {
        id: model.id,
        priceSource: "openrouter",
        inputPer1M: orEntry.inputPer1M,
        outputPer1M: orEntry.outputPer1M,
      }

      // Derive cacheReadMultiplier from input_cache_read / prompt ratio
      if (
        orEntry.inputCacheRead !== undefined &&
        orEntry.promptPerToken > 0
      ) {
        const ratio = orEntry.inputCacheRead / orEntry.promptPerToken
        if (Number.isFinite(ratio)) {
          entry.cacheReadMultiplier = round6(ratio)
        }
      }

      // Derive cacheWriteMultiplier from input_cache_write / prompt ratio
      if (
        orEntry.inputCacheWrite !== undefined &&
        orEntry.promptPerToken > 0
      ) {
        const ratio = orEntry.inputCacheWrite / orEntry.promptPerToken
        if (Number.isFinite(ratio)) {
          entry.cacheWriteMultiplier = round6(ratio)
        }
      }

      // Derive cacheWrite1hMultiplier from input_cache_write_1h / prompt ratio
      if (orEntry.inputCacheWrite1h !== undefined && orEntry.promptPerToken > 0) {
        const ratio = orEntry.inputCacheWrite1h / orEntry.promptPerToken
        if (Number.isFinite(ratio)) {
          entry.cacheWrite1hMultiplier = round6(ratio)
        }
      }

      if (orEntry.tiers) entry.tiers = orEntry.tiers

      entries.push(entry)
    } else {
      console.log(`  No pricing found for: ${model.id}`)
    }
  }

  // Some Anthropic model generations "age out" of the live /v1/models
  // listing into a dated-only id (e.g. claude-opus-4-5-20251101) while the
  // bare "latest" spelling (claude-opus-4-5) stays a valid, callable
  // back-compat id — just no longer separately listed. Mechanically derive
  // the bare form from every dated entry (strip the trailing -YYYYMMDD),
  // priced IDENTICALLY to its dated sibling, rather than leaving that bare
  // id to either disappear or need a hand-typed number that drifts from the
  // real one. Skips a bare id that's already a distinct, separately-priced
  // entry (a live, non-aged model should never be silently overwritten).
  const byId = new Map(entries.map((e) => [e.id, e]))
  for (const entry of entries) {
    const bare = entry.id.replace(/-\d{8}$/, "")
    if (bare === entry.id) continue
    if (byId.has(bare)) continue
    const bareEntry = { ...entry, id: bare }
    entries.push(bareEntry)
    byId.set(bare, bareEntry)
  }

  // Sort alphabetically by id
  entries.sort((a, b) => a.id.localeCompare(b.id))

  const date = new Date().toISOString()
  const priceSourceLabel = officialPrices
    ? "platform.claude.com pricing page, OpenRouter fallback per row"
    : `OpenRouter pricing — Anthropic pricing page unusable: ${officialProblem}`
  const banner = `// GENERATED FILE — do not edit; regenerate with scripts/catalog-sync/sync-anthropic.mjs (data: ${idSource} + ${priceSourceLabel}, synced ${date})\n\n`

  const body = entries
    .map((e) => {
      const pricing = `inputPer1M: ${e.inputPer1M}, outputPer1M: ${e.outputPer1M}`
      const extraParts = []
      if (e.cacheReadMultiplier !== undefined) {
        extraParts.push(`cacheReadMultiplier: ${e.cacheReadMultiplier}`)
      }
      if (e.cacheWriteMultiplier !== undefined) {
        extraParts.push(`cacheWriteMultiplier: ${e.cacheWriteMultiplier}`)
      }
      if (e.cacheWrite1hMultiplier !== undefined) {
        extraParts.push(`cacheWrite1hMultiplier: ${e.cacheWrite1hMultiplier}`)
      }
      if (e.tiers) {
        extraParts.push(serializeTiers(e.tiers))
      }
      const cache = extraParts.length > 0 ? `, ${extraParts.join(", ")}` : ""
      return `  ${JSON.stringify(e.id)}: { ${pricing}${cache}, priceSource: ${JSON.stringify(e.priceSource)}, vendor: "anthropic", provider: "anthropic" },`
    })
    .join("\n")

  const file = `${banner}export const ANTHROPIC_GENERATED_PRICING = {\n${body}\n} as const\n`

  writeFileSync(OUTPUT_PATH, file, "utf-8")
  console.log(`\u2713 Wrote ${OUTPUT_PATH}`)
  console.log(`  ${entries.length} models with pricing written`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})