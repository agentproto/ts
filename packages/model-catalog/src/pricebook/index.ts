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
 * What it returns is `calculateCost(...).baseCostUsd`: the cost before any
 * markup, and ignoring a per-model `overrideCreditCost` (that is a credit
 * price, which belongs to the pricer's margin, not to a provider cost).
 *
 * It fails closed: an unknown model, a route with a variable price (the catalog stores it as a negative rate), an event it cannot read a quantity from,
 * or an LLM with no pricing row answers `null`, which a pricer turns into an
 * "unpriced" error. It never answers 0 for something it cannot price. A quantity
 * the catalog's own dispatcher rejects (a usage of the wrong kind for the
 * model) throws, as the dispatcher does.
 */
import { calculateCost, type CostUsage } from "../cost/index.js"
import { resolvePricing } from "../llm/index.js"
import { getModel } from "../registry/index.js"

/** What the book reads from an event. A pricer's own event type has all of these. */
export interface PriceBookEvent {
  kind: string
  /** Catalog model id or alias. */
  model?: string
  /** For an audio model: `characters` or `seconds` picks the quantity `units` counts (default: the model's own billing unit). */
  op?: string
  /** Image: outputs. Video: clips. Audio: characters or seconds (see `op`). Default 1. */
  units?: number
  /**
   * The full usage the dispatcher prices, when `units` is not enough: an LLM
   * needs its token counts (and a prompt-length tier is priced on the whole
   * request, so tokens cannot be split across events); a video with resolution,
   * duration or mode multipliers needs them too. Its `kind` must match the model's.
   * When present it is used as given and `units` is ignored.
   */
  catalogUsage?: CostUsage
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
}

const finite = (n: number | undefined, dflt: number): number | null => {
  const v = n ?? dflt
  return Number.isFinite(v) && v >= 0 ? v : null
}

/** The usage the dispatcher prices for an event with only `units` and `op`, or null when that is not enough. */
function usageFromUnits(event: PriceBookEvent, modelId: string): { usage: CostUsage; times: number } | null {
  const model = getModel(modelId)
  if (!model) return null
  const units = finite(event.units, 1)
  if (units === null) return null
  switch (model.kind) {
    case "image":
      return { usage: { kind: "image", numOutputs: Math.max(1, Math.ceil(units)) }, times: 1 }
    case "video": {
      // Multipliers (resolution, duration, mode) change the price: without them in `catalogUsage` the quote would be too low.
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

export function createModelCatalogPriceBook(opts: ModelCatalogPriceBookOptions = {}): ModelCatalogPriceBook {
  return {
    cost(event) {
      const modelId = event.model
      if (!modelId) return null
      if (event.catalogUsage?.kind === "llm") {
        // An LLM is priced by its own table (a route-style id can have a row the registry does not list): no row means no price, unless the host accepts the catalog's default rate.
        if (!resolvePricing(modelId) && opts.unpricedLlm !== "default-rate") return null
      } else if (!getModel(modelId)) {
        return null
      }

      let usage: CostUsage
      let times = 1
      if (event.catalogUsage) {
        usage = event.catalogUsage
      } else {
        const fromUnits = usageFromUnits(event, modelId)
        if (!fromUnits) return null
        usage = fromUnits.usage
        times = fromUnits.times
      }
      const r = calculateCost(modelId, usage)
      if (r.isFallback && opts.unpricedLlm !== "default-rate") return null
      const amount = r.baseCostUsd * times
      return Number.isFinite(amount) && amount >= 0 ? { amount, currency: "USD" } : null
    },
  }
}
