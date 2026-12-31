/**
 * A price book over this catalog: the provider COST of one metered event, in
 * USD, for any catalog model. It is the `catalog` cost source of a usage
 * pricer such as the one in `@agentproto/billing/spend`: the pricer asks the
 * book what the provider charges, then applies its own margin, floor and
 * rate. Nothing here knows a margin, a credit or a rate.
 *
 * Structural on purpose: the types below mirror the two-field shapes a pricer
 * expects (`cost(event) => { amount, currency } | null`), so this package does
 * not import the billing package and the billing package does not import the
 * catalog. Any pricer with the same shape can use it.
 *
 * What it returns is the provider cost before any markup (the same quantity
 * as `calculateCost(...).baseCostUsd`), ignoring a per-model
 * `overrideCreditCost` (that is a credit price, which belongs to the pricer's
 * margin, not to a provider cost). LLM lookups are exact by default: a
 * verbatim catalog key or exact alias, or a canonical route ref resolved
 * through its route table (`opencode/gpt-5.4`, `vendor/product@requesty`, …),
 * never a substring match, unless the caller opts into the legacy fallback
 * with `allowFuzzyLlm`.
 *
 * It fails closed: an unknown model, a route with a variable price (the catalog stores it as a negative rate), an event it cannot read a quantity from,
 * or an LLM with no pricing row answers `null`, which a pricer turns into an
 * "unpriced" error. It never answers 0 for something it cannot price: a zero or
 * missing quantity (for an audio model, the quantity the model BILLS on, not
 * just any field), a `detail` of the wrong kind for the model, and a video whose
 * `detail` leaves out a multiplier the model declares all answer `null`.
 *
 * Stricter than the dispatcher on purpose: the dispatcher prices a multiplier
 * value it has no table entry for at 1.0; this book refuses it (`null`), since a
 * provider cost quoted too low is a silent loss.
 */
import { calculateCost, CostUsageKindMismatchError, type CostUsage } from "../cost/index.js"
import {
  DEFAULT_PRICING,
  llmProviderCost,
  resolveBatchPricing,
  resolvePricing,
  resolvePricingExact,
  type LLMPricing,
} from "../llm/index.js"
import { getModel } from "../registry/index.js"
import { resolveLlmModelRoute, tryParseModelRef } from "../route-identity/index.js"

/** What the book reads from an event. A pricer's own event type has all of these. */
export interface PriceBookEvent {
  kind: string
  /** Catalog model id or alias. */
  model?: string
  /** Delivery mode used to bill an LLM event. */
  billing?: "standard" | "batch"
  /** For an audio model: `characters` or `seconds` picks the quantity `units` counts (default: the model's own billing unit). */
  op?: string
  /** Image: outputs. Video: clips. Audio: characters or seconds (see `op`). Default 1. */
  units?: number
  /**
   * (A usage pricer's `UsageEvent.detail`.) The full usage the dispatcher prices, when `units` is not enough: an LLM
   * needs its token counts (and a prompt-length tier is priced on the whole
   * request, so tokens cannot be split across events); a video with resolution,
   * duration or mode multipliers needs them too. Its `kind` must match the model's.
   * When present it is used as given and `units` is ignored.
   */
  detail?: unknown
}

export interface PriceBookCost {
  /** Major units of `currency`. */
  amount: number
  currency: "USD"
}

export interface ModelCatalogPriceBook {
  cost(event: PriceBookEvent): PriceBookCost | null
}

export interface ModelCatalogPriceBookOptions {
  /**
   * An LLM id with no pricing row: `refuse` (default) answers `null`;
   * `default-rate` lets the catalog's cheap-model default price it, which can
   * under-charge a model whose real cost is higher.
   */
  unpricedLlm?: "refuse" | "default-rate"
  /**
   * Opt in to the legacy substring fallback in LLM pricing lookup. Default
   * `false`: an LLM id resolves only by exact catalog key/alias or an exact
   * route-table reference, so e.g. `my-gpt-4o` never silently prices as
   * `gpt-4o` and `opencode/gpt-5.4` prices its own OpenCode Zen row.
   */
  allowFuzzyLlm?: boolean
}

const finite = (n: number | undefined, dflt: number): number | null => {
  const v = n ?? dflt
  return Number.isFinite(v) && v >= 0 ? v : null
}

/**
 * Exact LLM row lookup for the price book: a verbatim catalog key or alias,
 * else a canonical ref resolved through the route tables. Never the legacy
 * substring scan.
 */
function resolveExactLlmRow(modelId: string): LLMPricing | undefined {
  const exact = resolvePricingExact(modelId)
  if (exact) return exact
  const ref = tryParseModelRef(modelId)
  if (!ref) return undefined
  const route = resolveLlmModelRoute(ref)
  // A route can synthesize DEFAULT_PRICING for an unknown product (custom
  // routes, unpriced HuggingFace providers). That is not a real row; the
  // explicit `unpricedLlm: "default-rate"` option is the only way to use it.
  if (!route || route.pricingFallback) return undefined
  return route.pricing
}

/** The usage the dispatcher prices for an event with only `units` and `op`, or null when that is not enough. */
function usageFromUnits(event: PriceBookEvent, modelId: string): { usage: CostUsage; times: number } | null {
  const model = getModel(modelId)
  if (!model) return null
  const units = finite(event.units, 1)
  // A non-positive quantity is not a quote (an image would otherwise bill one output for zero, an audio would be quoted at 0).
  if (units === null || (model.kind !== "llm" && units <= 0)) return null
  switch (model.kind) {
    case "image":
      return { usage: { kind: "image", numOutputs: Math.max(1, Math.ceil(units)) }, times: 1 }
    case "video": {
      // Multipliers (resolution, duration, mode) change the price: without them in `detail` the quote would be too low.
      const m = model.def.pricing.multipliers
      if (m && Object.values(m).some(v => v && Object.keys(v).length > 0)) return null
      return { usage: { kind: "video" }, times: units }
    }
    case "audio": {
      const unit = event.op === "characters" || event.op === "seconds" ? event.op : /char/.test(model.def.pricing.billingUnit as string) ? "characters" : "seconds"
      return { usage: unit === "characters" ? { kind: "audio", characters: units } : { kind: "audio", seconds: units }, times: 1 }
    }
    case "voice":
      // A voice is metadata, not a priced unit: the quantity needs an explicit `op`.
      if (event.op !== "characters" && event.op !== "seconds") return null
      return { usage: event.op === "characters" ? { kind: "audio", characters: units } : { kind: "audio", seconds: units }, times: 1 }
    case "llm":
      return null
  }
}

const num = (v: unknown): boolean => v === undefined || (typeof v === "number" && Number.isFinite(v) && v >= 0)

/** `detail` read as a dispatcher usage, or null when it is not one (never trusted blindly: it comes through an untyped field). */
function usageOfDetail(detail: unknown): CostUsage | null {
  if (typeof detail !== "object" || detail === null) return null
  const d = detail as Record<string, unknown>
  switch (d.kind) {
    case "llm":
      return typeof d.inputTokens === "number" && typeof d.outputTokens === "number" && num(d.inputTokens) && num(d.outputTokens) && num(d.cacheReadInputTokens) && num(d.cacheCreationInputTokens) && num(d.cacheCreation1hInputTokens) ? (d as unknown as CostUsage) : null
    case "image":
      return num(d.numOutputs) ? (d as unknown as CostUsage) : null
    case "video":
      return num(d.duration) ? (d as unknown as CostUsage) : null
    case "audio": {
      // A quantity must be there and above 0: an audio usage with none would be quoted at 0, a free action.
      const q = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && v > 0
      return num(d.characters) && num(d.seconds) && (q(d.characters) || q(d.seconds)) ? (d as unknown as CostUsage) : null
    }
    default:
      return null
  }
}

export function createModelCatalogPriceBook(opts: ModelCatalogPriceBookOptions = {}): ModelCatalogPriceBook {
  return {
    cost(event) {
      const modelId = event.model
      if (!modelId) return null
      const detail = event.detail === undefined ? undefined : usageOfDetail(event.detail)
      if (event.detail !== undefined && !detail) return null
      if (event.billing === "batch" && (detail?.kind !== "llm" || !resolveBatchPricing(modelId))) {
        return null
      }
      if (detail?.kind === "llm" && !opts.allowFuzzyLlm) {
        // Exact lookup is the default: only a verbatim catalog key or alias
        // prices. Bypass calculateCost/calculateLLMCreditCost here because
        // both still use the legacy substring resolver for LLM ids.
        const row = event.billing === "batch" ? resolveBatchPricing(modelId) : resolveExactLlmRow(modelId)
        if (!row || row.variablePricing === true) {
          if (opts.unpricedLlm !== "default-rate") return null
          const known = getModel(modelId)
          if (known && known.kind !== "llm") return null
          console.warn(
            row?.variablePricing === true
              ? `[model-catalog] createModelCatalogPriceBook: "${modelId}" has variable pricing — billing at DEFAULT_PRICING (inputPer1M ${DEFAULT_PRICING.inputPer1M}, outputPer1M ${DEFAULT_PRICING.outputPer1M}) instead of treating its 0/0 placeholders as free.`
              : `[model-catalog] createModelCatalogPriceBook: no pricing for "${modelId}" — billing at DEFAULT_PRICING (inputPer1M ${DEFAULT_PRICING.inputPer1M}, outputPer1M ${DEFAULT_PRICING.outputPer1M}).`,
          )
          const fallback = llmProviderCost(DEFAULT_PRICING, detail)
          return Number.isFinite(fallback.productionCost) && fallback.productionCost >= 0
            ? { amount: fallback.productionCost, currency: "USD" }
            : null
        }
        const cost = llmProviderCost(row, detail)
        return Number.isFinite(cost.productionCost) && cost.productionCost >= 0
          ? { amount: cost.productionCost, currency: "USD" }
          : null
      }
      if (detail?.kind === "llm") {
        // Legacy opt-in (`allowFuzzyLlm`): an LLM is priced by its own table
        // (a route-style id can have a row the registry does not list): no row
        // means no price, unless the host accepts the catalog's default rate.
        const row = resolvePricing(modelId)
        if (!row && opts.unpricedLlm !== "default-rate") return null
        if (row?.variablePricing && opts.unpricedLlm !== "default-rate") return null
      } else if (!getModel(modelId)) {
        return null
      }

      // A video model with multipliers is only quoted when the detail names a value for every multiplier table it declares (a missing one would default to 1.0: too low).
      if (detail?.kind === "video") {
        const model = getModel(modelId)
        const mult = model?.kind === "video" ? model.def.pricing.multipliers : undefined
        for (const dim of ["resolution", "duration", "mode"] as const) {
          const table = mult?.[dim]
          if (!table || Object.keys(table).length === 0) continue
          const v = detail[dim]
          if (v === undefined || !(String(v) in table)) return null
        }
      }

      let usage: CostUsage
      let times = 1
      if (detail) {
        usage = detail
      } else {
        const fromUnits = usageFromUnits(event, modelId)
        if (!fromUnits) return null
        usage = fromUnits.usage
        times = fromUnits.times
      }
      let r
      try {
        r = calculateCost(modelId, usage, { billing: event.billing })
      } catch (e) {
        // A usage of the wrong kind for the model is not a price.
        if (e instanceof CostUsageKindMismatchError) return null
        throw e
      }
      if (r.isFallback && opts.unpricedLlm !== "default-rate") return null
      // An audio model bills one dimension (characters or seconds): a usage that fills only the other would be quoted at 0.
      if (usage.kind === "audio" && !((r.breakdown.quantity ?? 0) > 0)) return null
      const amount = r.baseCostUsd * times
      return Number.isFinite(amount) && amount >= 0 ? { amount, currency: "USD" } : null
    },
  }
}
