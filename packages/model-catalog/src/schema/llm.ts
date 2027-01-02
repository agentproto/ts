import { z } from "zod"
import { baseEntryShape } from "./base.js"

export const LlmBatchFacetSchema = z.object({
  supported: z.boolean(),
  multiplier: z.number().positive().optional(),
  windowMs: z.number().int().positive().optional(),
  maxRequests: z.number().int().positive().optional(),
  maxInlineRequests: z.number().int().positive().optional(),
  maxBytes: z.number().int().positive().optional(),
  cancellation: z.enum(["supported", "unsupported", "conditional"]),
  webhook: z.boolean(),
})
export type LlmBatchFacet = Readonly<z.infer<typeof LlmBatchFacetSchema>>

/**
 * LLM pricing — token-based. Mirrors the historical `LLMPricing` shape in
 * `packages/core/src/config/llm-pricing.ts` so the existing
 * `calculateLLMCreditCost` formula carries over verbatim.
 */
export const LlmPricingEndpointSchema = z.object({
  providerName: z.string(),
  tag: z.string().optional(),
  inputPer1M: z.number().nonnegative(),
  outputPer1M: z.number().nonnegative(),
  cacheReadMultiplier: z.number().nonnegative().optional(),
  cacheWriteMultiplier: z.number().nonnegative().optional(),
  cacheWrite1hMultiplier: z.number().nonnegative().optional(),
  quantization: z.string().optional(),
  available: z.boolean(),
  status: z.number().int().optional(),
})
export type LlmPricingEndpoint = z.infer<typeof LlmPricingEndpointSchema>

/**
 * One charge a source bills besides its token rates. Mirrors
 * `LLMPricingSurcharge` in `../llm/catalog.ts`: `kind` names the unit, `usd`
 * is the amount per unit (absent = unknown, never free), and `key` carries the
 * source's own price key on `unknown` rows.
 */
export const LlmPricingSurchargeSchema = z.object({
  kind: z.enum([
    "web_search_per_request",
    "per_request",
    "image",
    "audio",
    "internal_reasoning",
    "unknown",
  ]),
  usd: z.number().positive().optional(),
  key: z.string().optional(),
})
export type LlmPricingSurcharge = z.infer<typeof LlmPricingSurchargeSchema>

export const LlmPricingSchema = z.object({
  inputPer1M: z.number().nonnegative(),
  outputPer1M: z.number().nonnegative(),
  creditInputPer1M: z.number().nonnegative(),
  creditOutputPer1M: z.number().nonnegative(),
  cacheReadMultiplier: z.number().nonnegative().optional(),
  cacheWriteMultiplier: z.number().nonnegative().optional(),
  cacheWrite1hMultiplier: z.number().nonnegative().optional(),
  variablePricing: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  supportsTools: z.boolean().optional(),
  supportsImageInput: z.boolean().optional(),
  // Per-hosting-provider rates from the source's per-model price panel.
  // Optional: existing rows and consumers keep the flat route-level fields.
  endpoints: z.array(LlmPricingEndpointSchema).optional(),
  // ISO date the endpoints rows were last observed to change. Optional and
  // only meaningful alongside `endpoints`; absent means the age is unknown.
  endpointsAsOf: z.string().optional(),
  // Charges billed besides the token rates (per search, per request, per
  // image/audio/reasoning token). See `LLMPricing.surcharges`.
  surcharges: z.array(LlmPricingSurchargeSchema).optional(),
  // Prompt-length tiers (Claude Haiku 5.5 over 100k, …). See `LLMPricing.tiers`.
  tiers: z
    .array(
      z.object({
        aboveInputTokens: z.number().int().nonnegative(),
        inputPer1M: z.number().nonnegative(),
        outputPer1M: z.number().nonnegative(),
        cacheReadMultiplier: z.number().nonnegative().optional(),
        cacheWriteMultiplier: z.number().nonnegative().optional(),
      })
    )
    .optional(),
  // Router (how we call the model) vs vendor (who made it). See
  // `LLMPricing` in ../llm/catalog.ts for the contract.
  provider: z.string().optional(),
  vendor: z.string().optional(),
})
export type LlmPricing = z.infer<typeof LlmPricingSchema>

export const LLMEntrySchema = z.object({
  ...baseEntryShape,
  kind: z.literal("llm"),
  pricing: LlmPricingSchema,
  contextWindow: z.number().int().positive().optional(),
  batch: LlmBatchFacetSchema.optional(),
})
export type LLMEntry = z.infer<typeof LLMEntrySchema>
