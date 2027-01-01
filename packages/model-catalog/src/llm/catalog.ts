/**
 * LLM Pricing Catalog — per-token costs for all LLM models.
 *
 * Migrated from `packages/core/src/config/llm-pricing.ts` (commit `eeb1acdc`
 * era). The original location now re-exports from here so every existing
 * consumer (orchestrator dynamic imports, agent-analytics) keeps working.
 *
 * Prices in USD per 1M tokens (input and output separated).
 * Credit costs are what we charge users (includes margin).
 */

import type { CatalogProvider } from "../schema/base.js"
import type { LlmBatchFacet } from "../schema/llm.js"
import { getProviderBatchFacet, isDiscountedXaiBatchModel } from "./batch.js"

/**
 * One hosting provider's rate for a route, from the source's own per-host
 * price panel (OpenRouter's public `GET /api/v1/models/{id}/endpoints` today).
 * Prices are USD per 1M tokens; cache multipliers are ratios against this
 * endpoint's own `inputPer1M` (same convention as the route-level fields
 * above). Route-agnostic on purpose: any source that publishes per-host rates
 * fills the same rows, so consumers never special-case a provider name.
 */
export interface LLMPricingEndpoint {
  /** Hosting provider name (OpenRouter `provider_name`, e.g. "DeepInfra"). */
  providerName: string
  /**
   * The source's routing tag for this endpoint (e.g. "deepinfra/fp4") — the
   * HOST KEY every consumer joins on: it is what the router accepts as a pin
   * and what a per-host data-policy entry matches. `providerName` is the
   * fallback when a source publishes no tag, and display text otherwise.
   */
  tag?: string
  /** Provider cost: $ per 1M input tokens */
  inputPer1M: number
  /** Provider cost: $ per 1M output tokens */
  outputPer1M: number
  /** Cache-read price as a ratio of this endpoint's `inputPer1M`. */
  cacheReadMultiplier?: number
  /** Cache-write (default 5-minute TTL) price as a ratio of `inputPer1M`. */
  cacheWriteMultiplier?: number
  /** Cache-write (1-hour TTL) price as a ratio of `inputPer1M`. */
  cacheWrite1hMultiplier?: number
  /** Provider quantization (e.g. "fp8", "fp4", "bf16", "unknown"). */
  quantization?: string
  /** True when OpenRouter reports the endpoint as available (`status === 0`). */
  available: boolean
  /** Raw OpenRouter endpoint status code (0 = available; negative = degraded/down). */
  status?: number
}

/**
 * One charge a source bills on top of its token rates, so that a caller's
 * maximum cost per call is more than its input/output tokens predict.
 *
 * `usd` is the amount in USD **per unit of the charge**, not a normalized
 * total: for `web_search_per_request` and `per_request` that unit is one
 * request, for `image` / `audio` / `internal_reasoning` one token of that
 * modality (the same unit the source prices it in). Scale it by the count the
 * call actually incurs — the source does not state that count. An `unknown`
 * row's `usd` is NOT comparable with a per-request row's: the source prices an
 * unmodelled key in whatever unit that key means (often one token, e.g.
 * `image_output` or `input_audio_cache`), so an `unknown` amount is a per-unit
 * rate of its own kind. The amount keeps the source's precision (a per-token
 * charge can be below 1e-6) and is never rounded to a rate grid. Absent `usd`
 * means the charge exists but its amount could not be read: treat the call as
 * unbounded, never as free.
 *
 * - `web_search_per_request`: one billed web search.
 * - `per_request`: a flat charge once per call, whatever the tokens.
 * - `image` / `audio`: one image / audio token.
 * - `internal_reasoning`: one reasoning token.
 * - `unknown`: a key the generator does not model yet; it is still billed.
 */
export type LLMPricingSurcharge = {
  kind:
    | "web_search_per_request"
    | "per_request"
    | "image"
    | "audio"
    | "internal_reasoning"
    | "unknown"
  /** USD per unit of `kind`; absent when the source's amount is unreadable. */
  usd?: number
  /** The source's own price key, carried only by `kind: "unknown"` rows. */
  key?: string
}

export interface LLMPricing {
  /** Optional batch capability override for this route. */
  batch?: LlmBatchFacet
  /** Provider cost: $ per 1M input tokens */
  inputPer1M: number
  /** Provider cost: $ per 1M output tokens */
  outputPer1M: number
  /**
   * Charges the source bills besides its token rates, so the token rates
   * above do not bound what one call costs. Generator-owned
   * (`llm:openrouter`): one row per non-token price key the source carries.
   * Absent when the source bills tokens only, and never inferred from an id.
   */
  surcharges?: readonly LLMPricingSurcharge[]
  /**
   * True when the source reports a variable price (OpenRouter's `"-1"`
   * sentinel) instead of a fixed per-token rate. The numeric prices are 0
   * placeholders in that case and must never be rendered as negative rates.
   */
  variablePricing?: boolean
  /**
   * True when the source reports that the model supports reasoning. Absent
   * when the source does not carry reasoning metadata.
   */
  reasoning?: boolean
  /**
   * Whether the source reports tool calling support for this model. Absent
   * when the source does not carry tools metadata; never inferred from the id.
   */
  supportsTools?: boolean
  /**
   * Whether the source reports image input support for this model. Absent
   * when the source does not carry modality metadata; never inferred from the id.
   */
  supportsImageInput?: boolean
  /**
   * Strategic per-model centicredit override for input. Bypasses the
   * default `inputPer1M × text-markup / CC_USD_RATE` formula. Use only
   * for explicit loss-leader / promo models — formula path is
   * cost-plus-margin by construction and self-heals when providers
   * change rates.
   *
   * Unit: **centicredits per 1M input tokens** (1 displayed credit =
   * 100 cc). Example: `overrideCreditInputPer1M: 1000` charges 10
   * displayed credits per 1M input tokens.
   */
  overrideCreditInputPer1M?: number
  /** Same as `overrideCreditInputPer1M`, for output tokens. Unit: cc/1M. */
  overrideCreditOutputPer1M?: number
  /**
   * Provider-side discount for cache-read tokens (Anthropic prompt
   * caching: ~10% of base input). Default 1.0 — no cache discount —
   * for providers without prompt caching. Applies to BOTH the
   * provider-cost calculation AND the derived credit cost so the
   * margin holds for cached vs uncached tokens.
   */
  cacheReadMultiplier?: number
  /**
   * Provider-side premium for cache-creation tokens (Anthropic prompt
   * caching: ~125% of base input — slightly more than uncached, but
   * the savings come from subsequent reads). Default 1.0. Applies to
   * BOTH sides like `cacheReadMultiplier`.
   */
  cacheWriteMultiplier?: number
  /**
   * Provider-side premium for 1-hour cache-creation tokens (Anthropic: 2x
   * base input, against 1.25x for the 5-minute write above). Absent = the
   * route publishes no separate 1-hour rate and 1-hour writes are billed at
   * `cacheWriteMultiplier`, which UNDER-counts when the real rate is higher:
   * a route that can serve 1-hour caching should carry this field.
   */
  cacheWrite1hMultiplier?: number
  /**
   * Per-hosting-provider rates for this route, from the source's per-model
   * price panel. Additive/optional: the flat fields above stay the route-level
   * rate every existing consumer reads. Each row carries its own input/output
   * prices, cache multipliers, quantization and availability.
   */
  endpoints?: readonly LLMPricingEndpoint[]
  /**
   * ISO date (`YYYY-MM-DD`) at which this route's `endpoints` rows were last
   * observed to CHANGE — the date of the read, not of the sync run.
   * Generator-owned: stamped from a hash of the rows through
   * `packages/catalog-sync/src/fetched-at.mjs`, so an unchanged panel keeps
   * its committed date and `catalog-sync generate --check` stays green between
   * real moves. Absent when the source publishes no per-host rates for the
   * route, or when the rows predate this field: treat absent as "date
   * unknown", never as "fresh".
   */
  endpointsAsOf?: string
  /**
   * Prompt-length price tiers, ascending by `aboveInputTokens`. The flat
   * fields above are the base tier (short prompts); a request whose prompt
   * is LONGER than a tier's `aboveInputTokens` is billed at that tier's
   * rates instead — for ALL of its tokens, output included, not just the
   * part past the threshold. Example: Claude Haiku 5.5 is $0.10/$0.50 up to
   * 100k prompt tokens and $0.50/$2.50 over it.
   *
   * "Prompt length" is the request's whole input: uncached + cache-read +
   * cache-write tokens. Pick the tier with {@link selectPricingTier}; never
   * read `inputPer1M` directly for a model that may carry tiers.
   *
   * Generator-owned: emitted from the source's `min_prompt_tokens`
   * overrides (OpenRouter `pricing.overrides`).
   */
  tiers?: readonly LLMPricingTier[]
  /**
   * Dated promotional price. The flat fields are the PROMO rates; from
   * `until` (ISO date, inclusive: the promo is over ON that day) `then`
   * replaces them. Read through {@link effectivePricing} (every resolver here
   * does) rather than the raw fields. Generator-owned (`sync-copilot.mjs`).
   * Without `then` the stated price is kept: the weekly sync picks up the
   * new price once the vendor publishes it.
   */
  promo?: {
    until: string
    then?: { inputPer1M: number; outputPer1M: number; cacheReadMultiplier?: number }
  }
  /**
   * Subscriptions whose budget covers this model. Descriptive metadata: the
   * flat prices above stay the list price, and `resolvePricing` /
   * `calculateLLMCreditCost` do not read this field; a consumer that routes by
   * marginal cost reads it itself. Generator-owned (`sync-mistral.mjs`,
   * `"mistral-vibe"`).
   */
  subscriptionIncluded?: readonly string[]
  /**
   * Router / SDK used to call the model. Same model can be reachable via
   * multiple providers — `claude-sonnet-4-5` is `provider: "anthropic"`
   * when called through the Anthropic SDK and `provider: "openrouter"`
   * when routed through OpenRouter. Distinct from `vendor`: this is HOW
   * we reach the model, not WHO made it.
   *   - bare ids (`claude-sonnet-4-5`, `gpt-4o`, `gemini-2.5-flash`)
   *     → `"anthropic" | "openai" | "google"` (direct providers)
   *   - slash ids (`anthropic/claude-sonnet-4-5`, `qwen/qwen3-coder`)
   *     → `"openrouter"` (always — the slash is the OpenRouter route
   *     convention and the OpenRouter SDK is what runs them)
   *
   * The runtime can still pass an explicit `connectorUsed` to
   * `emitUsageEvent` — that wins over this default and covers the
   * edge case where a guild has multiple connectors and the
   * dispatcher routed to a non-default one.
   */
  provider?: CatalogProvider
  /**
   * Who authored / built the model. Permanent attribute, independent of
   * the router: `claude-sonnet-4-5` is always `vendor: "anthropic"`
   * regardless of whether `provider` is `"anthropic"` (direct) or
   * `"openrouter"` (proxied). Used for display labels, BYOK gating, and
   * analytics grouping. Examples: `anthropic`, `openai`, `google`,
   * `moonshot`, `mistralai`, `minimax`, `meta`, `qwen`, `deepseek`.
   */
  vendor?: string
  /**
   * ISO date (`YYYY-MM-DD`) this id was first seen by a catalog-sync run.
   * Generator-owned (currently emitted by `llm:openrouter` / `llm:requesty`;
   * hand-maintained catalog rows below leave it unset) — backfilled from the
   * provider's own creation timestamp when the source has one, else the
   * sync run's date, and NEVER mutated once stamped. See
   * `packages/catalog-sync/src/added-at.ts` and
   * `packages/catalog-sync/README.md` for the full convention.
   */
  addedAt?: string
  /**
   * Which source supplied THIS row's numbers. Generator-owned and purely
   * informational — nothing routes or bills on it; it exists so a reviewer
   * reading a sync diff can tell a first-party price change from a router's
   * passthrough rate drifting.
   *
   * Emitted by the native syncs that read the vendor's own pricing page,
   * where that page and OpenRouter genuinely disagree on some rows:
   *   - `"openai"` — `platform.openai.com/docs/pricing.md`
   *     (`scripts/catalog-sync/sync-openai.mjs`).
   *   - `"anthropic"` — `platform.claude.com/docs/en/about-claude/pricing.md`
   *     (`sync-anthropic.mjs`).
   *   - `"moonshot"` — `platform.kimi.ai/docs/pricing/chat.md`
   *     (`sync-moonshot.mjs`).
   *   - `"minimax"` — `platform.minimax.io/docs/guides/pricing-paygo.md`
   *     (`sync-minimax.mjs`).
   *   - `"github-copilot"` — GitHub Copilot's own price list
   *     (`data/tables/copilot/models-and-pricing.yml` in github/docs,
   *     `sync-copilot.mjs`): what Copilot bills for ids the native vendors do
   *     not spell the same way (dotted `claude-sonnet-5.5`) or do not serve
   *     (`mai-code-2`, Microsoft's MAI models).
   *   - `"openrouter"` — OpenRouter's rate, used where the vendor's page
   *     does not list the id. For Moonshot that is the price of whichever
   *     host OpenRouter routes to, not Moonshot's own.
   */
  priceSource?: "openai" | "anthropic" | "moonshot" | "minimax" | "openrouter" | "github-copilot"
  /**
   * Which list this row's ID came from. Also generator-owned and
   * informational. `"openrouter"` marks an id that the provider's own
   * `/v1/models` does not list — for OpenAI that is mostly ids which
   * structurally cannot appear there (`<base>:batch` is a separate endpoint,
   * `gpt-oss-*` is open-weights and not served by OpenAI's API) plus ids the
   * syncing account has no entitlement to. They are kept rather than dropped
   * precisely so the catalog is not a function of whose key ran the sync.
   */
  idSource?: "openai" | "openrouter"
}

/**
 * One prompt-length price tier of an {@link LLMPricing}. Applies when the
 * request's prompt is strictly longer than `aboveInputTokens`. Cache
 * multipliers are relative to THIS tier's `inputPer1M`; absent = inherit
 * the base tier's multiplier.
 */
export interface LLMPricingTier {
  aboveInputTokens: number
  inputPer1M: number
  outputPer1M: number
  cacheReadMultiplier?: number
  cacheWriteMultiplier?: number
  cacheWrite1hMultiplier?: number
}

/** The subset of {@link LLMPricing} {@link selectPricingTier} reads. */
interface TieredTokenPricing {
  inputPer1M: number
  outputPer1M: number
  cacheReadMultiplier?: number
  cacheWriteMultiplier?: number
  cacheWrite1hMultiplier?: number
  tiers?: readonly LLMPricingTier[]
}

/**
 * Flatten `pricing` to the rates that apply to a request whose prompt is
 * `promptTokens` long (uncached + cache-read + cache-write input). Returns
 * `pricing` unchanged when it has no tiers or the prompt is within the base
 * tier; otherwise a copy with the highest tier whose `aboveInputTokens` the
 * prompt exceeds spread over the base rates.
 */
export function selectPricingTier<T extends TieredTokenPricing>(
  pricing: T,
  promptTokens: number
): T {
  let selected: LLMPricingTier | undefined
  for (const tier of pricing.tiers ?? []) {
    if (
      promptTokens > tier.aboveInputTokens &&
      (selected === undefined || tier.aboveInputTokens > selected.aboveInputTokens)
    ) {
      selected = tier
    }
  }
  if (!selected) return pricing
  return {
    ...pricing,
    inputPer1M: selected.inputPer1M,
    outputPer1M: selected.outputPer1M,
    cacheReadMultiplier: selected.cacheReadMultiplier ?? pricing.cacheReadMultiplier,
    cacheWriteMultiplier: selected.cacheWriteMultiplier ?? pricing.cacheWriteMultiplier,
    cacheWrite1hMultiplier: selected.cacheWrite1hMultiplier ?? pricing.cacheWrite1hMultiplier,
  }
}

import { OPENROUTER_ROUTES } from "./openrouter-routes.generated.js"
import { pricingRegistry, CC_USD_RATE } from "../pricing/index.js"
import { CONTEXT_WINDOWS, type ContextWindowEntry } from "./context-windows.generated.js"
import { MISTRAL_GENERATED_PRICING } from "./mistral-pricing.generated.js"
import { MOONSHOT_GENERATED_PRICING } from "./moonshot-pricing.generated.js"
import { ANTHROPIC_GENERATED_PRICING } from "./anthropic-pricing.generated.js"
import { GOOGLE_GENERATED_PRICING } from "./google-pricing.generated.js"
import {
  OPENAI_GENERATED_PRICING,
  OPENAI_GENERATED_UNPRICED_IDS,
} from "./openai-pricing.generated.js"
import { MINIMAX_GENERATED_PRICING } from "./minimax-pricing.generated.js"
import { XAI_GENERATED_PRICING } from "./xai-pricing.generated.js"
import { COPILOT_GENERATED_PRICING } from "./copilot-pricing.generated.js"

/**
 * Explicit, named, reasoned manual pricing — the ONLY sanctioned form of
 * hand-written pricing left in this catalog. An id lands here for exactly
 * one of two reasons, stated per-entry in `reason`:
 *   - no generator covers this id at all (a structural gap — a "-latest"
 *     alias spelling, a retired preview, a build-suffix/alias mismatch), or
 *   - the value is a known-unverified placeholder that predates any sync.
 *
 * An id a generator DOES cover is priced by that generator directly and
 * NEVER duplicated here, regardless of whether the (now deleted) hand-typed
 * row used to disagree with the generated value — generated wins
 * unconditionally on a divergence; see the PR body's divergence table for
 * every case that applied to, and the exact two values each side had.
 */
export const PRICING_OVERRIDES: Record<string, LLMPricing & { reason: string }> = {
  // claude-opus-4-5 / claude-haiku-4-5 / claude-sonnet-4-5 (bare) and
  // grok-4.20 / grok-4.20-reasoning / grok-4.20-multi-agent used to live
  // here as hand-typed numbers, justified by "no generator produces this
  // exact spelling" — true, but that only justifies the id's EXISTENCE, not
  // hand-typing its PRICE when a same-model sibling under a different id is
  // already generated (Anthropic's dated form, xAI's own declared alias).
  // Fixed at the generator, not papered over here:
  //   - sync-anthropic.mjs now mechanically derives every bare "aged-out"
  //     id from its dated sibling (strip the -YYYYMMDD suffix), same price.
  //   - sync-xai.mjs now expands every model's own `aliases` array from
  //     xAI's live payload into additional priced entries.
  // Both bare-id sets are gone from this map for good — see the PR body's
  // divergence table for what the old hand-typed numbers here were wrong
  // by (these were on ids adapters/auth-profiles actually spawn).

  "kimi-k2-0905-preview": {
    reason:
      "Not present in Moonshot's current live model list (api.moonshot.ai/v1/models returned 4 models total on the sync run that produced moonshot-pricing.generated.ts) -- likely retired or renamed since this row was hand-added.",
    inputPer1M: 0.6, outputPer1M: 2.5, cacheReadMultiplier: 0.25, vendor: "moonshot", provider: "moonshot",
  },

  "kimi-k2-thinking": {
    reason:
      "Same as kimi-k2-0905-preview -- absent from Moonshot's current live model list.",
    inputPer1M: 0.6, outputPer1M: 2.5, cacheReadMultiplier: 0.25, vendor: "moonshot", provider: "moonshot",
  },

  "kimi-k2-thinking-turbo": {
    reason:
      "Same as kimi-k2-0905-preview -- absent from Moonshot's current live model list.",
    inputPer1M: 1.15, outputPer1M: 8.0, cacheReadMultiplier: 0.13, vendor: "moonshot", provider: "moonshot",
  },

  "kimi-k2-turbo-preview": {
    reason:
      "Same as kimi-k2-0905-preview -- absent from Moonshot's current live model list.",
    inputPer1M: 1.15, outputPer1M: 8.0, cacheReadMultiplier: 0.13, vendor: "moonshot", provider: "moonshot",
  },

  "kimi-k2.5": {
    reason:
      "Same as kimi-k2-0905-preview -- absent from Moonshot's current live model list.",
    inputPer1M: 0.6, outputPer1M: 3.0, cacheReadMultiplier: 0.17, vendor: "moonshot", provider: "moonshot",
  },

  "gpt-5-codex": {
    reason:
      "Priced by neither automated source: absent from OpenRouter's openai/* listing under this exact id, and absent from OpenAI's own pricing page, which now lists only gpt-5.3-codex for the Codex family. OpenAI's /v1/models DOES list the id, so the generator emits it in OPENAI_GENERATED_UNPRICED_IDS (existence) and this row supplies the price (gpt-5 rates, which is what Codex billed at).",
    inputPer1M: 1.25, outputPer1M: 10.0, cacheReadMultiplier: 0.1, vendor: "openai", provider: "openai",
  },

  "o1-mini": {
    reason:
      "No generated counterpart -- not present in OpenRouter's openai/* listing under this exact id.",
    inputPer1M: 0.55, outputPer1M: 2.2, vendor: "openai", provider: "openai",
  },

  "o3-deep-research": {
    reason:
      "No generated counterpart -- not present in OpenRouter's openai/* listing under this exact id.",
    inputPer1M: 10.0, outputPer1M: 40.0, cacheReadMultiplier: 0.25, vendor: "openai", provider: "openai",
  },

  "o4-mini-deep-research": {
    reason:
      "No generated counterpart -- not present in OpenRouter's openai/* listing under this exact id.",
    inputPer1M: 2.0, outputPer1M: 8.0, cacheReadMultiplier: 0.25, vendor: "openai", provider: "openai",
  },
}

/** `PRICING_OVERRIDES` stripped of its `reason` field — what actually gets
 *  spread into `LLM_PRICING_CATALOG`; `reason` is documentation, not a
 *  pricing field. */
const PRICING_OVERRIDES_PRICING: Record<string, LLMPricing> = Object.fromEntries(
  Object.entries(PRICING_OVERRIDES).map(([id, { reason: _reason, ...pricing }]) => [id, pricing])
)

export const LLM_PRICING_CATALOG = {
  // Every provider below is fully generated from that provider's own live
  // sync (`scripts/catalog-sync/sync-*.mjs`) — existence AND price both come
  // from the provider's native id space wherever the provider exposes one
  // (Anthropic, xAI, MiniMax, Moonshot, Mistral, Google-via-remap, and — as of
  // the OpenAI native-source sync — OpenAI, from `api.openai.com/v1/models`
  // plus its own published pricing page); OpenRouter supplies PRICE only for
  // those, never ids, apart from the OpenAI ids `/v1/models` structurally
  // cannot list (`:batch`, `gpt-oss-*`) — each of those carries
  // `idSource: "openrouter"`. On any id a generator covers,
  // the generated value wins UNCONDITIONALLY — no hand-typed row duplicates
  // an id a generator already prices, even where they used to disagree; see
  // the PR body's divergence table. `PRICING_OVERRIDES` above is the only
  // surviving hand-written pricing, spread last, one reasoned entry per id.
  // Copilot's own price list goes FIRST so every native generator below wins
  // on an id both spell identically; it only supplies ids nobody else prices
  // (mai-code-*, dotted claude-sonnet-5.5, ...). See sync-copilot.mjs.
  // Widened to LLMPricing: Copilot rows carry no route `provider` (Copilot is
  // not a CatalogProvider), and consumers read `.provider` off every row.
  ...(COPILOT_GENERATED_PRICING as Readonly<Record<keyof typeof COPILOT_GENERATED_PRICING, LLMPricing>>),
  ...MISTRAL_GENERATED_PRICING,
  ...MOONSHOT_GENERATED_PRICING,
  ...ANTHROPIC_GENERATED_PRICING,
  ...GOOGLE_GENERATED_PRICING,
  ...OPENAI_GENERATED_PRICING,
  ...MINIMAX_GENERATED_PRICING,
  ...XAI_GENERATED_PRICING,
  ...PRICING_OVERRIDES_PRICING,

  // ── OpenRouter routes — generated by `scripts/catalog-sync` from
  // https://openrouter.ai/api/v1/models. Re-run
  // `pnpm --filter @agentproto/catalog-sync sync:openrouter`
  // to refresh.
  ...OPENROUTER_ROUTES,
} satisfies Record<string, LLMPricing>

/**
 * Every canonical catalog model id. Existence is NOT the same question as
 * "does this id have a price" — `LLM_PRICING_CATALOG`'s keys alone used to
 * answer both, which meant a real, live, provider-published model with no
 * pricing row yet (the Anthropic `claude-opus-4-6` incident: synced by
 * `catalog-sync`, present in `CONTEXT_WINDOWS`, absent here) simply ceased
 * to exist anywhere downstream — invisible in `agentproto models`, unlisted
 * in every adapter's native allow-list, silently resolved to a stale alias.
 * `LlmModelId` now unions the pricing keys with `CONTEXT_WINDOWS` (each
 * provider's own synced `/v1/models` id list — see
 * `packages/catalog-sync/src/generators/llm-context-windows.ts` — carries
 * ids independent of whether a price has synced yet), `OPENROUTER_ROUTES`
 * (thousands of ids, self-updating), and `OPENAI_GENERATED_UNPRICED_IDS`
 * (ids `api.openai.com/v1/models` lists that neither OpenAI's pricing page
 * nor OpenRouter prices — mostly dated snapshots like `gpt-5.4-2026-03-05`.
 * OpenAI's `/v1/models` publishes no context window, so unlike the other
 * providers these ids cannot ride in via `CONTEXT_WINDOWS`; they need their
 * own existence-only list, which is exactly what that export is).
 * A model can be a member of this type
 * with `resolvePricing` returning `undefined` for it — callers MUST treat
 * that as "price not yet known," never as "doesn't exist" (see
 * `ResolvedModel`'s `pricing?` in `registry/index.ts`, and `isKnownLlmId`
 * below for an existence-only check). Downstream curation/config should
 * still constrain ids to this type so a typo is a build error.
 *
 * That last point is why the generator emits `OPENAI_GENERATED_UNPRICED_IDS`
 * as a literal tuple (`[...] as const`, and `[] as const` when empty) and
 * never as `readonly string[]`: indexing the latter with `[number]` yields
 * plain `string`, which would widen this whole union to `string` and turn
 * every id typo back into a silent runtime miss. Tested at the source, in
 * catalog-sync's `openai-catalog.test.ts`.
 */
export type LlmModelId =
  | keyof typeof LLM_PRICING_CATALOG
  | keyof typeof CONTEXT_WINDOWS
  | keyof typeof OPENROUTER_ROUTES
  | (typeof OPENAI_GENERATED_UNPRICED_IDS)[number]

/** `OPENAI_GENERATED_UNPRICED_IDS` as a membership set (the array is small,
 *  but `isKnownLlmId` is on hot lookup paths). */
const OPENAI_UNPRICED_ID_SET: ReadonlySet<string> = new Set(OPENAI_GENERATED_UNPRICED_IDS)

/**
 * True iff `modelId` is a real, known catalog id — regardless of whether it
 * has a price yet. Use this (not `resolvePricing(id) !== undefined`) to
 * answer "does this model exist"; use `resolvePricing`/`resolvePricingExact`
 * to answer "what does it cost" — the two questions are independent by
 * design, see `LlmModelId`'s doc comment.
 */
export function isKnownLlmId(modelId: string): boolean {
  return (
    modelId in LLM_PRICING_CATALOG ||
    modelId in CONTEXT_WINDOWS ||
    modelId in OPENROUTER_ROUTES ||
    OPENAI_UNPRICED_ID_SET.has(modelId)
  )
}

/**
 * Every known LLM id that has NO pricing row (`CONTEXT_WINDOWS` ∪
 * `OPENROUTER_ROUTES` ∪ `OPENAI_GENERATED_UNPRICED_IDS`, minus whatever
 * `LLM_PRICING_CATALOG` already prices) — the enumeration `listModels`'s
 * `llm` branch needs to surface a known-but-unpriced model instead of
 * silently dropping it. Each entry carries its provider when derivable (see
 * `getModelProvider`).
 */
export function listUnpricedKnownLlmIds(): Array<{
  id: string
  provider: CatalogProvider | undefined
}> {
  const ids = new Set<string>([
    ...Object.keys(CONTEXT_WINDOWS),
    ...Object.keys(OPENROUTER_ROUTES),
    ...OPENAI_GENERATED_UNPRICED_IDS,
  ])
  const result: Array<{ id: string; provider: CatalogProvider | undefined }> = []
  for (const id of ids) {
    if (id in LLM_PRICING_CATALOG) continue
    result.push({ id, provider: getModelProvider(id) })
  }
  return result
}

// ── Aliases (map model IDs to catalog keys) ─────────────────────────────

export const MODEL_ALIASES = {
  // Anthropic — alias targets must be real Anthropic model ids since
  // `resolveAlias` feeds the result straight to the SDK.
  //
  // `claude-opus-4-6` / `claude-sonnet-4-6` used to alias here to 4.5 —
  // the silent-downgrade bug this PR fixes (agentproto catalog-sync). Both
  // are now real, directly-priced `LlmModelId`s via
  // `ANTHROPIC_GENERATED_PRICING` above; an alias pointing them at 4.5
  // would just re-introduce the same silent downgrade, so it's removed,
  // not kept.
  "claude-4-opus": "claude-opus-4-5",
  "claude-4-sonnet": "claude-sonnet-4-5",
  "claude-3-5-haiku": "claude-haiku-4-5",
  "claude-haiku-4-5-20251001": "claude-haiku-4-5",
  // Back-compat: configs persisted under the old (invalid) catalog keys
  // route to the renamed canonical keys instead of 404'ing at Anthropic.
  "claude-opus-4": "claude-opus-4-5",
  "claude-sonnet-4": "claude-sonnet-4-5",
  "claude-haiku-3.5": "claude-haiku-4-5",
  // Google — slash-prefixed forms collapse to the direct catalog keys.
  // Bare `gemini-3.1-pro-preview` / `gemini-3-flash-preview` /
  // `gemini-2.5-flash-lite` / `gemini-3.1-flash-lite` are now real catalog
  // entries with their own verified pricing (direct match wins over alias).
  "gemini-3.1-flash-lite-preview": "gemini-3.1-flash-lite",
  "google/gemini-3.1-pro-preview": "gemini-3.1-pro-preview",
  "google/gemini-3.5-flash": "gemini-3.5-flash",
  "google/gemini-3-flash-preview": "gemini-3-flash-preview",
  "google/gemini-3.1-flash-lite": "gemini-3.1-flash-lite",
  "google/gemini-2.5-flash": "gemini-2.5-flash",
  "google/gemini-2.5-flash-lite": "gemini-2.5-flash-lite",
  "google/gemini-2.5-pro": "gemini-2.5-pro",
  // OpenAI
  "openai/gpt-4.1": "gpt-4.1",
  "openai/gpt-4.1-mini": "gpt-4.1-mini",
  "openai/gpt-4.1-nano": "gpt-4.1-nano",
  "openai/gpt-5": "gpt-5",
  "openai/gpt-5.1": "gpt-5.1",
  "openai/gpt-5.2": "gpt-5.2",
  "openai/gpt-5.4": "gpt-5.4",
  "openai/gpt-5.4-mini": "gpt-5.4-mini",
  "openai/gpt-5.4-nano": "gpt-5.4-nano",
  "openai/gpt-5.5": "gpt-5.5",
  "openai/o3": "o3",
  "openai/o4-mini": "o4-mini",
  "openai/o3-mini": "o3-mini",
  "openai/o1": "o1",
  "openai/o1-mini": "o1-mini",
  // MiniMax — lowercase / OpenRouter forms collapse to direct.
  "minimax-m2": "MiniMax-M2",
  "minimax-m2.1": "MiniMax-M2.1",
  "minimax-m2.5": "MiniMax-M2.5",
  "minimax-m2.7": "MiniMax-M2.7",
  // Moonshot — friendly version aliases.
  "kimi-k2": "kimi-k2.5",
  "moonshotai/kimi-k2.5": "kimi-k2.5",
  "moonshotai/kimi-k2.6": "kimi-k2.6",
  "moonshotai/kimi-k2.7-code": "kimi-k2.7-code",
  "moonshotai/kimi-k3": "kimi-k3",
  // Mistral
  "mistralai/mistral-large-latest": "mistral-large-latest",
  "mistralai/mistral-small-latest": "mistral-small-latest",
  "mistralai/mistral-medium-latest": "mistral-medium-latest",
  "mistralai/mistral-medium-3-5": "mistral-medium-3-5",
  "mistralai/codestral-latest": "codestral-latest",
  "mistralai/ministral-8b-latest": "ministral-8b-latest",
  "mistralai/magistral-small-latest": "magistral-small-latest",
  // xAI — alias grok-latest to grok-4.3 (current default).
  "grok-latest": "grok-4.3",
} satisfies Record<string, string>

/** Every alias id that resolves to a canonical model — the alias keys. */
export type LlmModelAlias = keyof typeof MODEL_ALIASES

/** Any model id the catalog recognises — canonical key or alias. */
export type KnownLlmId = LlmModelId | LlmModelAlias

// Typed wide views for dynamic (arbitrary-string) lookups. `satisfies`
// drops the string index signature on the consts above, so the
// resolution functions — which take untrusted `modelId: string` — index
// through these instead of the literal-keyed originals.
const PRICING_BY_ID: Record<string, LLMPricing> = LLM_PRICING_CATALOG
const ALIAS_BY_ID: Record<string, string> = MODEL_ALIASES

/**
 * `pricing` with a lapsed {@link LLMPricing.promo} resolved: on/after
 * `promo.until`, the promo's `then` rates replace the flat ones (a tiered
 * row's `tiers` are dropped, since `then` states no tiers). A row with no
 * promo, a promo still running, or no `then` comes back unchanged.
 */
export function effectivePricing<T extends LLMPricing>(pricing: T, now?: Date): T
export function effectivePricing(pricing: LLMPricing | undefined, now?: Date): LLMPricing | undefined
export function effectivePricing(pricing: LLMPricing | undefined, now: Date = new Date()): LLMPricing | undefined {
  const promo = pricing?.promo
  if (!pricing || !promo?.then || now.toISOString().slice(0, 10) < promo.until) return pricing
  const { promo: _promo, tiers: _tiers, ...rest } = pricing
  return {
    ...rest,
    inputPer1M: promo.then.inputPer1M,
    outputPer1M: promo.then.outputPer1M,
    cacheReadMultiplier: promo.then.cacheReadMultiplier ?? pricing.cacheReadMultiplier,
  }
}

/** Text capabilities a pricing row's source reports, with absent = unknown. */
export interface LlmTextCapabilities {
  tools?: boolean
  imageInput?: boolean
  reasoning?: boolean
}

/**
 * Project the source-reported text capabilities carried on a pricing row.
 * Returns `undefined` for an absent row and `{}` for a row whose source
 * published none — callers can distinguish "unknown model" from "known model,
 * no capability metadata". Never invents a value from the model id.
 */
export function llmTextCapabilities(row: LLMPricing | undefined): LlmTextCapabilities | undefined {
  if (!row) return undefined
  const out: LlmTextCapabilities = {}
  if (row.supportsTools !== undefined) out.tools = row.supportsTools
  if (row.supportsImageInput !== undefined) out.imageInput = row.supportsImageInput
  if (row.reasoning !== undefined) out.reasoning = row.reasoning
  return out
}

/**
 * Resolves a model id to its pricing entry. Tries direct match → alias →
 * partial-prefix match. Used both for cost computation and BYOK shadow
 * accounting; semantics are load-bearing for migration.
 */
export function resolvePricing(rawModelId: string): LLMPricing | undefined {
  // A `[1m]` context-lane hint is not part of the model's identity.
  const modelId = splitContextWindowHint(rawModelId).id
  // Direct match
  if (PRICING_BY_ID[modelId]) return effectivePricing(PRICING_BY_ID[modelId])
  // Alias
  const alias = ALIAS_BY_ID[modelId]
  if (alias && PRICING_BY_ID[alias]) return effectivePricing(PRICING_BY_ID[alias])
  // Partial match (e.g. "claude-sonnet-4-6-20260301" → "claude-sonnet-4")
  for (const key of Object.keys(PRICING_BY_ID)) {
    if (modelId.includes(key)) return effectivePricing(PRICING_BY_ID[key])
  }
  return undefined
}

/**
 * Like {@link resolvePricing} but WITHOUT the substring/partial-prefix
 * fallback — an id resolves ONLY on an exact catalog key or an exact alias.
 * The substring scan in `resolvePricing` (intended for dated snapshots like
 * `claude-sonnet-4-6-20260301` → `claude-sonnet-4`) also over-fires for
 * unrelated cross-product siblings (`gemini-2.5-flash-image` substring-hits
 * the `gemini-2.5-flash` row), so any caller that must PROVE a verbatim
 * first-party identity — e.g. the direct-vendor route restore in
 * `serviceableModelRoutes` — needs this exact form instead. Semantics of
 * `resolvePricing`/`resolveAlias` are intentionally left unchanged for their
 * existing callers.
 */
export function resolvePricingExact(rawModelId: string): LLMPricing | undefined {
  // A `[1m]` context-lane hint is not part of the model's identity.
  const modelId = splitContextWindowHint(rawModelId).id
  // Direct match
  if (PRICING_BY_ID[modelId]) return effectivePricing(PRICING_BY_ID[modelId])
  // Alias (exact key only — no substring fallback)
  const alias = ALIAS_BY_ID[modelId]
  if (alias && PRICING_BY_ID[alias]) return effectivePricing(PRICING_BY_ID[alias])
  return undefined
}

/**
 * Resolves a model id to its canonical catalog key (or the original id if no
 * match). Public surface for consumers that need the canonical id without
 * the pricing payload.
 */
export function resolveAlias(rawModelId: string): string {
  // A `[1m]` context-lane hint is not part of the model's identity.
  const modelId = splitContextWindowHint(rawModelId).id
  if (PRICING_BY_ID[modelId]) return modelId
  const alias = ALIAS_BY_ID[modelId]
  if (alias && PRICING_BY_ID[alias]) return alias
  for (const key of Object.keys(PRICING_BY_ID)) {
    if (modelId.includes(key)) return key
  }
  return rawModelId
}

/**
 * Resolves a model id to its live context window (max input tokens) and max
 * output tokens, sourced from `CONTEXT_WINDOWS`
 * (`packages/catalog-sync/src/generators/llm-context-windows.ts` — re-synced
 * from each provider's live `/v1/models` endpoint; never hand-maintain these
 * numbers). Covers Anthropic, Groq, xAI, and Moonshot — the providers that
 * publish this data live. Handles bare aliases the provider's own API doesn't
 * use ("claude-haiku-4-5" vs. the dated live id "claude-haiku-4-5-20251001")
 * via prefix match, then falls back through the pricing alias table for
 * older aliases. Returns undefined for ids no synced provider carries.
 */
export function resolveContextWindow(modelId: string): ContextWindowEntry | undefined {
  // A Claude Code context-lane hint ("claude-opus-5-5[1m]") names the SAME
  // model, so identity is looked up on the bare id — but the hint is the
  // caller's explicit lane choice, so it wins over the catalog's window.
  const { id, contextWindow: hinted } = splitContextWindowHint(modelId)
  const entry = lookupContextWindow(id)
  if (entry && hinted !== undefined) return { ...entry, contextWindow: hinted }
  return entry
}

/**
 * Split a trailing context-lane hint off a model id: `"claude-opus-5-5[1m]"`
 * → `{ id: "claude-opus-5-5", contextWindow: 1_000_000 }`. Claude Code (and
 * claude-agent-acp's model picker) spell the extended-context lane of a
 * model this way; the bracket is not part of the model's identity (pricing,
 * provider, catalog key) but IS an authoritative statement of its window.
 * Ids without a well-formed `[<n>k]` / `[<n>m]` suffix come back unchanged
 * with no `contextWindow`.
 */
export function splitContextWindowHint(modelId: string): { id: string; contextWindow?: number } {
  const match = /^(.+)\[(\d+(?:\.\d+)?)([km])\]$/i.exec(modelId)
  if (!match) return { id: modelId }
  const [, id, amount, unit] = match as unknown as [string, string, string, string]
  const contextWindow = Math.round(Number(amount) * (unit.toLowerCase() === "m" ? 1_000_000 : 1_000))
  return contextWindow > 0 ? { id, contextWindow } : { id }
}

function lookupContextWindow(modelId: string): ContextWindowEntry | undefined {
  if (CONTEXT_WINDOWS[modelId]) return CONTEXT_WINDOWS[modelId]
  const datedMatch = Object.keys(CONTEXT_WINDOWS)
    .filter(key => key.startsWith(`${modelId}-2`))
    .sort((a, b) => a.length - b.length)[0]
  if (datedMatch) return CONTEXT_WINDOWS[datedMatch]
  const alias = ALIAS_BY_ID[modelId]
  if (alias && CONTEXT_WINDOWS[alias]) return CONTEXT_WINDOWS[alias]
  return undefined
}

/**
 * Every live model id `CONTEXT_WINDOWS` carries for one provider — sourced
 * straight from that provider's own `/v1/models` sync (`llm-context-windows.ts`
 * generator), independent of whether the id has landed a pricing row yet.
 *
 * The one legitimate consumer of this today: an adapter's `models.allowed`
 * curation for its native (non-gateway) provider surface. Deriving that list
 * from here instead of a hand-typed array means a newly-published id (e.g.
 * Anthropic shipping `claude-opus-4-9`) becomes offerable the moment the next
 * catalog-sync run picks it up — no code change, no PR. An adapter that wants
 * to hide a specific id anyway (deprecated, not yet vetted) does so with its
 * OWN small denylist filtering this list's output, never by omitting the id
 * from a hand-typed allowlist that silently also hides every future id.
 */
export function listNativeModelIds(provider: ContextWindowEntry["provider"]): string[] {
  return Object.entries(CONTEXT_WINDOWS)
    .filter(([, entry]) => entry.provider === provider)
    .map(([id]) => id)
    .sort()
}

/**
 * Resolve a model id to its DEFAULT provider — the single source of truth for
 * "which SDK reaches this model when no per-model override is set". Reads the
 * resolved catalog entry's `provider` field (direct id → alias → partial
 * prefix, same resolution as `resolvePricing`). Returns undefined for unknown
 * ids so callers can fall back to their own heuristic.
 *
 * This is the abstraction that decouples the provider from the model-id STRING:
 * instead of inferring "claude-* → anthropic" at each call site, the provider
 * is an explicit catalog attribute. A model reachable through more than one
 * provider (e.g. Claude via the direct Anthropic SDK vs. OpenRouter) is held as
 * distinct catalog entries — the bare id (`claude-haiku-4-5`, provider
 * `anthropic`) and the slash route (`anthropic/claude-haiku-4.5`, provider
 * `openrouter`) — each carrying its own `provider`.
 */
export function getModelProvider(modelId: string): CatalogProvider | undefined {
  const pricedProvider = resolvePricing(modelId)?.provider
  if (pricedProvider) return pricedProvider
  // Fallback for a known-but-not-yet-priced id (see `LlmModelId`'s doc
  // comment) — CONTEXT_WINDOWS carries `provider` independent of pricing.
  // "groq" is a CONTEXT_WINDOWS provider but not a billing/auth
  // CatalogProvider (Groq never got a pricing generator — see the catalog
  // sync survey in the PR this comment shipped with), so it's excluded
  // rather than mis-cast.
  const cwProvider = resolveContextWindow(modelId)?.provider
  return cwProvider && cwProvider !== "groq" ? cwProvider : undefined
}

/**
 * The unified registry view of a model: canonical id, default provider, vendor,
 * and pricing — everything the routing + billing layers need from ONE lookup.
 * Returns undefined for unknown ids.
 */
export interface ModelRoute {
  /** Canonical catalog key (post-alias). */
  canonicalId: string
  /** Default provider — the SDK used when no per-model override is set. */
  provider?: CatalogProvider
  /** Model author/vendor (permanent; independent of the routing provider). */
  vendor?: string
  /** Billing pricing entry. */
  pricing: LLMPricing
  batch?: LlmBatchFacet
}

export function resolveModelRoute(modelId: string): ModelRoute | undefined {
  const pricing = resolvePricing(modelId)
  if (!pricing) return undefined
  const batch = resolveBatchFacet(modelId)
  return {
    canonicalId: resolveAlias(modelId),
    provider: pricing.provider,
    vendor: pricing.vendor,
    pricing,
    ...(batch === undefined ? {} : { batch }),
  }
}

/** Resolve native batch support for a catalog model or exact alias. */
export function resolveBatchFacet(modelId: string): LlmBatchFacet | undefined {
  const exact = resolvePricingExact(modelId)
  if (exact?.batch !== undefined) return exact.batch
  if (exact?.provider === undefined) return undefined
  const canonicalId = resolveAlias(modelId)
  if (exact.provider === "xai" && !isDiscountedXaiBatchModel(canonicalId)) return undefined
  if (exact.provider === "openai") {
    const hasBatchRow = canonicalId.endsWith(":batch") ||
      resolvePricingExact(`${canonicalId}:batch`)?.provider === "openai"
    // Older GPT-5 models document batch support but lack generated batch prices.
    const documented = ["gpt-5", "gpt-5-mini", "gpt-5-nano"].includes(canonicalId)
    if (!hasBatchRow && !documented) return undefined
  }
  return getProviderBatchFacet(exact.provider)
}

/** A published batch rate takes precedence over a derived catalog estimate. */
export function resolveBatchPricing(modelId: string): LLMPricing | undefined {
  const base = resolvePricingExact(modelId)
  if (base === undefined) return undefined
  const facet = resolveBatchFacet(modelId)
  if (!facet?.supported) return undefined

  const canonicalId = resolveAlias(modelId)
  if (canonicalId.endsWith(":batch")) return base
  const published = resolvePricingExact(`${canonicalId}:batch`)
  if (published !== undefined && published.provider === base.provider) return published

  const { multiplier } = facet
  if (multiplier === undefined) return undefined
  // Gemini 2.5 batch uses the standard cached-input rate.
  const standardCacheRate = base.provider === "google" && canonicalId.startsWith("gemini-2.5")
  const cacheMultiplier = standardCacheRate ? 1 / multiplier : 1
  const scale = <T extends LLMPricing | LLMPricingTier>(rates: T, cacheRead = rates.cacheReadMultiplier): T => ({
    ...rates,
    inputPer1M: rates.inputPer1M * multiplier,
    outputPer1M: rates.outputPer1M * multiplier,
    ...(cacheRead === undefined ? {} : { cacheReadMultiplier: cacheRead * cacheMultiplier }),
  })
  return {
    ...scale(base, standardCacheRate ? base.cacheReadMultiplier ?? 1 : base.cacheReadMultiplier),
    tiers: base.tiers?.map(tier => scale(tier)),
  }
}

/**
 * Default fallback: roughly gemini-flash pricing (cheapest). Unknown
 * model ids resolve to this — the formula path then computes credit
 * cost from `inputPer1M`/`outputPer1M`, so unknown models always price
 * at default markup × cheap-model rates, never at zero.
 */
export const DEFAULT_PRICING: LLMPricing = {
  inputPer1M: 0.15,
  outputPer1M: 0.6,
}

// ── Calculator ──────────────────────────────────────────────────────────

export interface LLMCreditCostResult {
  /**
   * Total **centicredits** to charge — what `useAccountCredits` debits
   * directly (ledger column is cc). Reflects any per-model override or
   * per-app markup; never below `MIN_CREDITS_PER_TURN_CC`.
   *
   * Unit: cc (1 displayed credit = 100 cc). Format for display with
   * `displayCredits(cc) → cr`.
   */
  credits: number
  /**
   * What the *pure formula* would have charged (provider cost ×
   * text-markup), independent of per-model overrides. Surfaced so
   * `usage_events.calculated_credits` can record the formula-derived
   * value next to the override-applied debit — easy reconciliation
   * against Langfuse traces. Unit: cc.
   */
  calculatedCredits: number
  /** Breakdown of `credits` (each in cc). */
  inputCredits: number
  outputCredits: number
  cacheReadCredits: number
  cacheWriteCredits: number
  /** Production cost in USD (true provider cost, with cache multipliers applied). */
  productionCost: number
  /** Model pricing used — already flattened to the request's prompt-length
   *  tier (see `selectPricingTier`), so its rates are the ones billed. */
  pricing: LLMPricing
  /** Whether fallback pricing was used */
  isFallback: boolean
  /** Markup actually applied. Same as `pricingRegistry.getMarkup("text", appId)` when no override. */
  markup: number
  /** True when a per-model `overrideCredit*Per1M` field bypassed the formula. */
  hasOverride: boolean
}

export interface LLMUsageBreakdown {
  /**
   * Input tokens that were NOT served from cache. With Anthropic prompt
   * caching, providers often report `inputTokens` already EXCLUDING
   * cached portions — pass the same number you'd pass to the legacy
   * 3-arg signature; cache fields are ADDED on top.
   */
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens?: number
  /** Cache-creation tokens written with the default 5-minute lifetime. */
  cacheCreationInputTokens?: number
  /**
   * Cache-creation tokens written with the 1-hour lifetime, counted APART from
   * `cacheCreationInputTokens` (never included in it) and billed at
   * `cacheWrite1hMultiplier`.
   */
  cacheCreation1hInputTokens?: number
}

export interface CalculateLLMCreditCostOptions {
  /** Use native batch rates. Local queue usage is priced as standard delivery. */
  billing?: "standard" | "batch"
  /**
   * App invoking the LLM. Routes per-app markup overrides registered
   * via `pricingRegistry.registerApp(appId, ...)`. When omitted, core
   * defaults apply.
   */
  appId?: string
  /**
   * Direct markup override (escape hatch for tests / one-off
   * reconciliation). When set, bypasses `pricingRegistry` for both
   * formula and `calculatedCredits` math. Takes precedence over
   * `appId`.
   */
  markupOverride?: number
}

/**
 * Env-time markup escape hatch. Honored only when no `appId` or
 * `markupOverride` is provided — i.e. the legacy global tune still
 * works while we migrate call sites onto the registry.
 *
 * Going forward, prefer `pricingRegistry.registerApp(appId, { markup:
 * { text: 2.0 } })` at boot — env-coupled markup makes tests flaky
 * and hides per-app drift.
 */
const ENV_MARKUP_OVERRIDE = process.env.LLM_PRICING_MARKUP
  ? Number(process.env.LLM_PRICING_MARKUP)
  : undefined
/**
 * Minimum centicredits billed per LLM turn. 1 cc = 0.01 displayed
 * credit ≈ $0.0001. Picked over 1 displayed credit (the old floor) so
 * we don't over-charge tiny calls just because input + output each
 * round up.
 */
const MIN_CREDITS_PER_TURN_CC = 1

/** Provider cost (USD) of one request on a given pricing row, split by meter. */
export interface LLMProviderCost {
  /** The row flattened to the request's prompt-length tier. */
  pricing: LLMPricing
  cacheReadIn: number
  cacheCreateIn: number
  cacheCreate1hIn: number
  cacheRead: number
  cacheWrite: number
  cacheWrite1h: number
  inputUsd: number
  cacheReadUsd: number
  /** 5-minute and 1-hour cache writes together. */
  cacheWriteUsd: number
  outputUsd: number
  productionCost: number
}

/**
 * Provider cost of `usage` on `pricing`, with no markup and no credits: the
 * single place cache read, 5-minute write and 1-hour write are priced. Every
 * route table row (direct, OpenRouter, Requesty, OpenCode) is an `LLMPricing`,
 * so any route can be priced here. A 1-hour write on a row with no
 * `cacheWrite1hMultiplier` falls back to the 5-minute write rate.
 */
export function llmProviderCost(row: LLMPricing, usage: LLMUsageBreakdown): LLMProviderCost {
  if (row.variablePricing === true) {
    throw new Error(
      "llmProviderCost: variable-priced route has no fixed per-token rate (the 0/0 prices are placeholders)"
    )
  }
  const cacheReadIn = Math.max(0, usage.cacheReadInputTokens ?? 0)
  const cacheCreateIn = Math.max(0, usage.cacheCreationInputTokens ?? 0)
  const cacheCreate1hIn = Math.max(0, usage.cacheCreation1hInputTokens ?? 0)

  // Prompt-length tiered models (Claude Haiku 5.5: 5x over 100k) bill the
  // WHOLE request at the tier its prompt length falls in, and the prompt
  // counts cached input too.
  const pricing = selectPricingTier(
    row,
    Math.max(0, usage.inputTokens) + cacheReadIn + cacheCreateIn + cacheCreate1hIn
  )
  const cacheRead = pricing.cacheReadMultiplier ?? 1.0
  const cacheWrite = pricing.cacheWriteMultiplier ?? 1.0
  // No published 1-hour rate: bill at the 5-minute write rate (never below it).
  const cacheWrite1h = pricing.cacheWrite1hMultiplier ?? cacheWrite

  // Cache multipliers apply to BOTH the provider cost AND the derived
  // credit cost. Margin holds across cached vs uncached tokens because
  // `creditPerToken = providerCostPerToken × markup × cacheMultiplier`.
  const inputUsd = (usage.inputTokens / 1_000_000) * pricing.inputPer1M
  const cacheReadUsd = (cacheReadIn / 1_000_000) * pricing.inputPer1M * cacheRead
  const cacheWriteUsd =
    (cacheCreateIn / 1_000_000) * pricing.inputPer1M * cacheWrite +
    (cacheCreate1hIn / 1_000_000) * pricing.inputPer1M * cacheWrite1h
  const outputUsd = (usage.outputTokens / 1_000_000) * pricing.outputPer1M
  return {
    pricing,
    cacheReadIn,
    cacheCreateIn,
    cacheCreate1hIn,
    cacheRead,
    cacheWrite,
    cacheWrite1h,
    inputUsd,
    cacheReadUsd,
    cacheWriteUsd,
    outputUsd,
    productionCost: inputUsd + cacheReadUsd + cacheWriteUsd + outputUsd,
  }
}

export function calculateLLMCreditCost(
  modelId: string,
  inputTokens: number,
  outputTokens: number
): LLMCreditCostResult
export function calculateLLMCreditCost(
  modelId: string,
  usage: LLMUsageBreakdown,
  opts?: CalculateLLMCreditCostOptions
): LLMCreditCostResult
export function calculateLLMCreditCost(
  modelId: string,
  inputOrUsage: number | LLMUsageBreakdown,
  outputTokensOrOpts?: number | CalculateLLMCreditCostOptions
): LLMCreditCostResult {
  // Disambiguate the 2-arg vs 3-arg / opts overload.
  const usage: LLMUsageBreakdown =
    typeof inputOrUsage === "number"
      ? {
          inputTokens: inputOrUsage,
          outputTokens:
            typeof outputTokensOrOpts === "number" ? outputTokensOrOpts : 0,
        }
      : inputOrUsage
  const opts: CalculateLLMCreditCostOptions =
    typeof outputTokensOrOpts === "object" && outputTokensOrOpts !== null
      ? outputTokensOrOpts
      : {}

  const rawResolved = opts.billing === "batch" ? resolveBatchPricing(modelId) : resolvePricing(modelId)
  if (opts.billing === "batch" && !rawResolved) {
    throw new Error(`No native batch pricing for "${modelId}"`)
  }
  // A variable-priced row's 0/0 rates are placeholders, not free pricing:
  // treat it like an unknown model and fall back to DEFAULT_PRICING (marked
  // `isFallback`, so callers such as the price book can refuse it).
  const variablePricing = rawResolved?.variablePricing === true
  const resolved = variablePricing ? undefined : rawResolved
  const isFallback = !resolved
  if (isFallback) {
    // `isFallback` is returned on `LLMCreditCostResult`/`CostResult` but
    // historically had no reader anywhere downstream — a model billed at
    // DEFAULT_PRICING's cheap-model rate instead of its real (possibly much
    // higher) provider cost had no observable signal anywhere except this
    // flag nobody checked. Surfacing it here (not changing the amount
    // charged — DEFAULT_PRICING's cost-plus-margin-at-cheap-rate behavior
    // is unchanged and intentional, see DEFAULT_PRICING's own doc comment)
    // makes a real under-charge visible in logs instead of silent.
    console.warn(
      variablePricing
        ? `[model-catalog] calculateLLMCreditCost: "${modelId}" has variable pricing — ` +
          `billing at DEFAULT_PRICING (inputPer1M ${DEFAULT_PRICING.inputPer1M}, ` +
          `outputPer1M ${DEFAULT_PRICING.outputPer1M}) instead of treating its 0/0 placeholders as free.`
        : `[model-catalog] calculateLLMCreditCost: no pricing for "${modelId}" — ` +
          `billing at DEFAULT_PRICING (inputPer1M ${DEFAULT_PRICING.inputPer1M}, ` +
          `outputPer1M ${DEFAULT_PRICING.outputPer1M}). If this model has a real, ` +
          `higher provider cost, this under-charges until it gets a pricing row.`
    )
  }
  const cost = llmProviderCost(resolved ?? DEFAULT_PRICING, usage)
  const { pricing, cacheReadIn, cacheCreateIn, cacheCreate1hIn, cacheRead, cacheWrite, cacheWrite1h } = cost
  const { inputUsd, cacheReadUsd, cacheWriteUsd, outputUsd, productionCost } = cost

  // ── 2. Markup resolution ──
  const markup =
    opts.markupOverride ??
    ENV_MARKUP_OVERRIDE ??
    pricingRegistry.getMarkup("text", opts.appId)

  // ── 3. Pure-formula credit math in **centicredits** (no overrides —
  // always computed for analytics / Langfuse reconciliation). Per-
  // component ceil keeps token rounding stable; at 1-cc precision the
  // rounding overhead is negligible vs the cost.
  const formulaInputCredits = Math.ceil((inputUsd * markup) / CC_USD_RATE)
  const formulaCacheReadCredits = Math.ceil(
    (cacheReadUsd * markup) / CC_USD_RATE
  )
  const formulaCacheWriteCredits = Math.ceil(
    (cacheWriteUsd * markup) / CC_USD_RATE
  )
  const formulaOutputCredits = Math.ceil((outputUsd * markup) / CC_USD_RATE)
  const formulaSubtotal =
    formulaInputCredits +
    formulaCacheReadCredits +
    formulaCacheWriteCredits +
    formulaOutputCredits
  const calculatedCredits = Math.max(formulaSubtotal, MIN_CREDITS_PER_TURN_CC)

  // ── 4. Charged credits — honor explicit per-model centicredit
  // override (`overrideCredit*Per1M`). Use only for strategic
  // deviations (loss-leaders / promos). The default formula path is
  // cost-plus-margin by construction.
  const inputOverrideCc = pricing.overrideCreditInputPer1M
  const outputOverrideCc = pricing.overrideCreditOutputPer1M
  const hasOverride =
    inputOverrideCc !== undefined || outputOverrideCc !== undefined

  const inputCredits =
    inputOverrideCc !== undefined
      ? Math.ceil((usage.inputTokens / 1_000_000) * inputOverrideCc)
      : formulaInputCredits
  const cacheReadCredits =
    inputOverrideCc !== undefined
      ? Math.ceil((cacheReadIn / 1_000_000) * inputOverrideCc * cacheRead)
      : formulaCacheReadCredits
  const cacheWriteCredits =
    inputOverrideCc !== undefined
      ? Math.ceil(
          ((cacheCreateIn * cacheWrite + cacheCreate1hIn * cacheWrite1h) / 1_000_000) *
            inputOverrideCc
        )
      : formulaCacheWriteCredits
  const outputCredits =
    outputOverrideCc !== undefined
      ? Math.ceil((usage.outputTokens / 1_000_000) * outputOverrideCc)
      : formulaOutputCredits

  const subtotal =
    inputCredits + cacheReadCredits + cacheWriteCredits + outputCredits
  const credits = Math.max(subtotal, MIN_CREDITS_PER_TURN_CC)

  return {
    credits,
    calculatedCredits,
    inputCredits,
    outputCredits,
    cacheReadCredits,
    cacheWriteCredits,
    productionCost,
    pricing,
    isFallback,
    markup,
    hasOverride,
  }
}

// ─── Cache stats ─────────────────────────────────────────────────────────

export interface CacheStats {
  /**
   * Cache hit rate as a 0..1 fraction of total input tokens (raw + cache
   * read + cache create). 0 means no cache activity, 1 means everything
   * read from cache, 0 for output-only calls. `null` when there were no
   * input tokens at all.
   */
  cacheHitRate: number | null
  /**
   * Provider USD we *saved* vs the same input billed at the uncached
   * rate. Cache reads at 0.1× save 0.9× of the input cost; cache writes
   * at 1.25× actually COST 0.25× more than uncached (negative savings).
   * Sum across both. Negative means cache-write overhead exceeded
   * cache-read savings (rare — usually means the prompt prefix was
   * cached on the first turn but never re-used).
   */
  providerCostSavedUsd: number
  /**
   * Centicredits the user *saved* vs the same input billed at the
   * uncached rate. Same sign convention as `providerCostSavedUsd`.
   * Unit: cc (format with `displayCredits(cc)` for UI).
   */
  creditsSaved: number
  /**
   * True iff the model carries cache multipliers in its pricing.
   * Useful for explaining "this model doesn't support caching" in UI.
   */
  cacheSupported: boolean
}

/**
 * Turn a credit-cost result into cache-utilisation stats. Pure compute.
 *
 * Use cases:
 *   - "Cache saved 87% on this call" in a UI tooltip.
 *   - Per-conversation dashboards: "across this conversation, prompt
 *     caching saved you $0.42 / 12 credits."
 *   - Regression alarms — if cacheHitRate drops below an expected
 *     threshold on a known-cacheable workload, something broke in
 *     prompt-prefix stability.
 *
 * Returns `cacheSupported: false` for models without cache multipliers
 * (gpt-4o-mini, gemini, mistral) — all fields are zero in that case
 * (no cache activity is possible).
 */
export function getCacheStats(
  modelId: string,
  usage: LLMUsageBreakdown,
  opts?: CalculateLLMCreditCostOptions
): CacheStats {
  const result = calculateLLMCreditCost(modelId, usage, opts)
  const cacheRead = result.pricing.cacheReadMultiplier ?? 1.0
  const cacheWrite = result.pricing.cacheWriteMultiplier ?? 1.0
  const cacheWrite1h = result.pricing.cacheWrite1hMultiplier ?? cacheWrite
  const cacheSupported =
    result.pricing.cacheReadMultiplier !== undefined ||
    result.pricing.cacheWriteMultiplier !== undefined ||
    result.pricing.cacheWrite1hMultiplier !== undefined

  const rawInput = Math.max(0, usage.inputTokens)
  const cacheReadIn = Math.max(0, usage.cacheReadInputTokens ?? 0)
  const cacheWrite5mIn = Math.max(0, usage.cacheCreationInputTokens ?? 0)
  const cacheWrite1hIn = Math.max(0, usage.cacheCreation1hInputTokens ?? 0)
  const cacheWriteIn = cacheWrite5mIn + cacheWrite1hIn
  const totalInput = rawInput + cacheReadIn + cacheWriteIn

  const cacheHitRate =
    totalInput === 0 ? null : (cacheReadIn + cacheWriteIn) / totalInput

  // What the cached tokens WOULD have cost at the uncached rate.
  // Savings = uncached cost − actual cost. Cache reads save (1-cacheRead)
  // of their token-equivalent input cost; cache writes save (1-cacheWrite),
  // which is negative for cacheWrite > 1.0.
  const uncachedCacheReadUsd =
    (cacheReadIn / 1_000_000) * result.pricing.inputPer1M
  const uncachedCacheWriteUsd =
    (cacheWriteIn / 1_000_000) * result.pricing.inputPer1M
  const actualCacheReadUsd = uncachedCacheReadUsd * cacheRead
  const actualCacheWriteUsd =
    (cacheWrite5mIn / 1_000_000) * result.pricing.inputPer1M * cacheWrite +
    (cacheWrite1hIn / 1_000_000) * result.pricing.inputPer1M * cacheWrite1h

  const providerCostSavedUsd =
    uncachedCacheReadUsd -
    actualCacheReadUsd +
    (uncachedCacheWriteUsd - actualCacheWriteUsd)

  // Credit-side savings mirror provider-side: cache multiplier × markup
  // = total discount applied to the user's bill. All math in cc.
  const inputRateCc =
    result.pricing.overrideCreditInputPer1M ??
    Math.ceil((result.pricing.inputPer1M * result.markup) / CC_USD_RATE)
  const uncachedCacheReadCredits = (cacheReadIn / 1_000_000) * inputRateCc
  const uncachedCacheWriteCredits = (cacheWriteIn / 1_000_000) * inputRateCc
  const creditsSaved =
    uncachedCacheReadCredits -
    result.cacheReadCredits +
    (uncachedCacheWriteCredits - result.cacheWriteCredits)

  return {
    cacheHitRate,
    providerCostSavedUsd,
    creditsSaved,
    cacheSupported,
  }
}
