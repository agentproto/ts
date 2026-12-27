/**
 * Per-session usage snapshot — the single place that decides a session's
 * `costUsd` and where that number came from.
 *
 * Two cost sources feed a session:
 *   - an adapter's own usage reader (`readUsage`, e.g. hermes reads its
 *     state.db) or an ACP `usage_update` that carries a `cost` block — these
 *     are authoritative, tagged `source: "adapter"`.
 *   - raw input/output token counts with NO adapter cost (ACP adapters like
 *     claude-code / mastracode that report tokens but not dollars) — here we
 *     price them ourselves against agentproto's in-repo LLM pricing catalog,
 *     tagged `source: "computed"`.
 *
 * When tokens exist but the model is absent from the catalog we NEVER
 * fabricate a price: `costUsd` is left undefined and the snapshot is tagged
 * `source: "no-pricing"`. A session with neither cost nor tokens is
 * `source: "none"`.
 *
 * This module is pure (the catalog lookup is injected) so the decision tree is
 * unit-testable without building the whole model catalog.
 */

import {
  DEFAULT_PRICING,
  resolvePricing,
  selectPricingTier,
  splitContextWindowHint,
  type LLMPricing,
  type LLMPricingTier,
} from "@agentproto/model-catalog/llm"
import {
  resolveLlmModelRoute,
  tryParseModelRef,
} from "@agentproto/model-catalog/route-identity"
import { WIDENING_ROUTES, normalizeRouterPrefixedId } from "../router-routes.js"

/** How a session's usage is billed: flat-rate `subscription`, pay-per-token
 *  `api-key`, a `free` model, or `unknown` (not determined). */
export type UsageBilling = "subscription" | "api-key" | "free" | "unknown"

/** Where a session's `costUsd` came from — see the module doc. */
export type UsageSource = "adapter" | "computed" | "no-pricing" | "none"

/** Per-token USD prices for a model (per 1M tokens), the subset of the
 *  catalog's `LLMPricing` this module needs. */
export interface TokenPricing {
  inputPer1M: number
  outputPer1M: number
  /** True when these prices are 0 placeholders for a variable-priced route,
   *  not a free rate. */
  variablePricing?: boolean
  /** Multiplier on `inputPer1M` for cache-read tokens (Anthropic: ~0.1).
   *  Absent = 1 (no discount), same default as the catalog. */
  cacheReadMultiplier?: number
  /** Multiplier on `inputPer1M` for cache-creation tokens (Anthropic:
   *  ~1.25). Absent = 1. */
  cacheWriteMultiplier?: number
  /** Prompt-length price tiers (catalog `LLMPricing.tiers`). */
  tiers?: readonly LLMPricingTier[]
}

/**
 * Token-detail and activity fields shared by every usage shape below. All
 * optional and never zero-filled: absent means "this source doesn't report
 * it", a present 0 is a measured zero.
 *
 *   - `cacheReadTokens` / `cacheWriteTokens`: prompt-cache reads / cache
 *     creation, cumulative. Kept OUT of `tokensIn` (which is uncached input
 *     only when a cache split is known).
 *   - `reasoningTokens`: thinking/reasoning tokens, cumulative. A subset of
 *     `tokensOut` for providers that bill them as output (Anthropic).
 *   - `turns`: completed turns (the descriptor's `turnsCompleted`).
 *   - `toolCalls`: tool calls the daemon observed, cumulative.
 *   - `durationMs`: wall time spent inside turns, cumulative.
 */
export interface UsageDetail {
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  genWallTokens?: number
  genWallMs?: number
  textWallTokens?: number
  textWallMs?: number
  reasoningWallTokens?: number
  reasoningWallMs?: number
  turns?: number
  toolCalls?: number
  durationMs?: number
}

/** The `UsageDetail` keys, in response order. */
export const USAGE_DETAIL_KEYS = [
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "turns",
  "toolCalls",
  "durationMs",
  "genWallTokens",
  "genWallMs",
  "textWallTokens",
  "textWallMs",
  "reasoningWallTokens",
  "reasoningWallMs",
] as const satisfies readonly (keyof UsageDetail)[]

/** Copy only the present (`number`) `UsageDetail` fields of `src`. */
export function pickUsageDetail(src: UsageDetail): UsageDetail {
  const out: UsageDetail = {}
  for (const k of USAGE_DETAIL_KEYS) {
    const v = src[k]
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v
  }
  return out
}

/** Pluggable pricing accessor — defaults to the in-repo catalog's
 *  `resolvePricing`, overridable in tests. Returns undefined for an
 *  unknown model (the caller then tags `no-pricing`). */
export type PricingResolver = (model: string) => TokenPricing | undefined

/**
 * What an adapter's usage reader (`readUsage`: hermes state.db, opencode.db,
 * the claude-code transcript JSONL) returns. Every field is cumulative for
 * the session and optional; `null` from the reader means "nothing found".
 */
export interface UsageReadResult {
  model?: string
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  /** Whether reasoning tokens are included in the output token count. */
  outputIncludesReasoning?: boolean
  /** Billing mode, when the reader can tell (native-TUI terminals). */
  billing?: UsageBilling
  /** Per-generation records, when the harness keeps one per completion
   *  (Vibe's journal, Claude Code's transcript, OpenCode's `session_message`,
   *  Codex's rollout). Cumulative counters alone cannot say how a session's
   *  speed VARIED; these can. See {@link GenerationUsage}. */
  generations?: readonly GenerationUsage[]
}

/**
 * One model generation — a single completion, tool-calling rounds included —
 * as a harness's own native record describes it.
 *
 * The point of reading them is the distribution: a session that alternates
 * 5 tok/s and 200 tok/s has the same cumulative average as one that runs at
 * 100 throughout, and only per-generation boundaries can tell the two apart.
 * They are also the only place a text/reasoning split is EXACT rather than
 * apportioned across a whole turn: each generation knows its own chunks.
 *
 * Every field is optional and never zero-filled. An adapter that cannot see a
 * boundary leaves it out — a missing start is "not measured", not "instant".
 */
export interface GenerationUsage {
  /** The harness's own id for this generation. It is the dedupe key, but on
   *  content, not on presence: a reader re-reads its journal every few seconds
   *  and re-reports what it already handed over, so an unchanged row is not
   *  written again — while a generation it saw open and reports again once
   *  closed does append its closed row (final boundaries, final tokens), and a
   *  reader of the log keeps the last row per id. */
  id: string
  /** Start and end of the generation, epoch ms. */
  startedAtMs?: number
  finishedAtMs?: number
  tokensOut?: number
  reasoningTokens?: number
  /** Whether `tokensOut` includes `reasoningTokens` in this harness. */
  outputIncludesReasoning?: boolean
  /** First and last text chunk the generation emitted, epoch ms. */
  firstTextAtMs?: number
  lastTextAtMs?: number
  /** First and last reasoning chunk, epoch ms. */
  firstReasoningAtMs?: number
  lastReasoningAtMs?: number
}

/** Where a reader should look for the session's native store — the spawn's
 *  cwd and isolated provider config dir (`CLAUDE_CONFIG_DIR` for
 *  claude-code). Readers that key only on the session id ignore it. */
export interface UsageReadContext {
  cwd?: string
  configDir?: string
}

/** Raw signals gathered over a turn, handed to `deriveSessionUsage`. */
export interface UsageComputeInput extends UsageDetail {
  /** Requested model id — needed to look up per-token prices. */
  model?: string
  /** Cost the adapter reported directly (readUsage or usage_update.cost).
   *  Present → authoritative, wins over token-based computation. */
  adapterCostUsd?: number
  tokensIn?: number
  tokensOut?: number
  outputIncludesReasoning?: boolean
  contextSize?: number
  contextUsed?: number
  /** When the session auth is a subscription, treat usage as flat-rate
   *  subscription billing (no per-token paid cost). */
  subscriptionAuth?: boolean
  /** Billing already known from the source (e.g. terminal reader). "unknown"
   *  means not determined and does not override a known subscription auth. */
  billing?: UsageBilling
}

/**
 * Measured throughput of one session: the tokens a model produced divided by
 * the wall time it spent producing them. Every rate comes from counters the
 * daemon already records (see `sessions/turn-timing.ts`) — a missing counter
 * omits its rate instead of reading as a measured zero, so a session that
 * never reported timing carries no `speed` block at all.
 */
export interface SessionSpeed {
  /** Output tokens (tool arguments included) per second of generation time. */
  outputTokensPerSec?: number
  /** Text tokens per second of text wall time. Only measurable once the
   *  harness says whether reasoning is inside the output count. */
  textTokensPerSec?: number
  /** Reasoning tokens per second of reasoning wall time. Absent when the
   *  session emitted reasoning tokens but no reasoning deltas to time. */
  reasoningTokensPerSec?: number
  /** Share of turn time spent generating; the remainder is tools and waits. */
  genShare?: number
  genWallMs?: number
  textWallMs?: number
  reasoningWallMs?: number
  /** Share of the visible output tokens the text wall accounts for. */
  textCoverage?: number
  /** Share of the reasoning tokens the reasoning wall accounts for. */
  reasoningCoverage?: number
  /** How the per-generation rates are distributed, when the harness records
   *  one row per generation — the median and p90 behind the cumulative
   *  averages above. */
  perGeneration?: GenerationSpeedStats
}

/**
 * A session's per-generation rates, cut into a shape a reader can act on: a
 * median says what a typical generation felt like, the p90 how bad the slow
 * ones get. Both are the same unit as `SessionSpeed`'s rates (tokens per
 * second, one decimal).
 *
 * Rates, not durations: a long generation is not a slow one, and a median of
 * durations would say which way the session writes, not how fast.
 */
export interface GenerationSpeedStats {
  /** How many generations the figures were taken over. */
  generations: number
  outputTokensPerSecMedian?: number
  outputTokensPerSecP90?: number
  textTokensPerSecMedian?: number
  textTokensPerSecP90?: number
  reasoningTokensPerSecMedian?: number
  reasoningTokensPerSecP90?: number
}

/**
 * Cumulative counters a rate is derived from: one shape, so a caller that holds
 * a single session's counters and a caller that already summed them over a
 * window divide the same way and never average ratios.
 */
export interface SpeedCounters {
  genWallTokens?: number
  genWallMs?: number
  textWallTokens?: number
  textWallMs?: number
  reasoningWallTokens?: number
  reasoningWallMs?: number
  /** Output tokens the text counters were accumulated against — the
   *  denominator of `textCoverage`. */
  tokensOut?: number
  /** Visible output count (reasoning excluded) when the caller already knows
   *  it. Wins over deriving it from `tokensOut` and the inclusion flag — the
   *  usage rollup sums each session's own visible count, so a bucket mixing
   *  harnesses that disagree on the split still divides correctly. */
  textTokens?: number
  reasoningTokens?: number
  outputIncludesReasoning?: boolean
  /** Turn time over the same window — the denominator of `genShare`. */
  durationMs?: number
}

/** The resolved usage snapshot — the shape `session_usage` returns and the
 *  durable `usage_snapshot` transcript record carries. Cost/token fields are
 *  omitted when absent so a missing value never reads as a measured zero. */
export interface SessionUsage extends UsageDetail {
  model?: string
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  outputIncludesReasoning?: boolean
  /** Output tokens excluding reasoning, when the split is known. */
  textTokens?: number
  /** Throughput block, present only for a session with timing counters.
   *  Attached by the read-time projection (`projectSessionUsage`) — never by
   *  `deriveSessionUsage`, which runs mid-turn and at write time, before a
   *  turn's wall time can be closed. */
  speed?: SessionSpeed
  contextSize?: number
  contextUsed?: number
  source: UsageSource
  /** Billing mode of the usage (see {@link UsageBilling}); absent = not
   *  determined (agent-cli sessions today). `costUsd` stays the value at API
   *  price; `paidCostUsd` is what the account actually pays. */
  billing?: UsageBilling
  paidCostUsd?: number
}

/**
 * A `contextUsed` greater than the reported `contextSize` cannot be tokens
 * currently occupying the context window — a window can't hold more tokens
 * than it is wide. At least one adapter's ACP server has been observed
 * putting a cumulative session-lifetime token total in this field instead
 * of a point-in-time occupancy figure (a long-running session's running
 * total can land tens of times past a fixed window, e.g. 14.2M reported
 * against a 200K window). A value that fails this check is provably not
 * what the field claims to be, so it's dropped rather than clamped: an
 * absent `contextUsed` reads as "unmeasured," a clamped one would read as
 * a plausible but fabricated occupancy percentage. `contextSize` itself is
 * untouched — it's a static model property, not the corrupted signal.
 *
 * When `contextSize` isn't known yet, `contextUsed` can't be disproven —
 * it's passed through unchanged rather than discarded.
 */
export function plausibleContextUsed(
  contextSize: number | undefined,
  contextUsed: number | undefined,
): number | undefined {
  if (contextUsed === undefined) return undefined
  if (contextSize !== undefined && contextUsed > contextSize) return undefined
  return contextUsed
}

/**
 * Price a session's model on the route it is actually billed through.
 *
 * Each router bills its own rate: a bare `kimi-k3` is direct Moonshot, but
 * `opencode-go/kimi-k3` is OpenCode Go and `moonshotai/kimi-k3@openrouter` is
 * OpenRouter. The router route tables are deliberately NOT spread into
 * `LLM_PRICING_CATALOG`, so `resolvePricing` alone would substring-match the
 * router id onto the DIRECT vendor row and cost the session at the wrong rate.
 * An id routed through one of the {@link WIDENING_ROUTES} routers therefore
 * resolves through `resolveLlmModelRoute`, and a router id with no row in its
 * router's table stays unpriced (`no-pricing`) rather than borrowing the
 * direct vendor's price. Everything else (bare ids, OpenRouter-native
 * `vendor/model` ids, other `@route`s) keeps `resolvePricing` semantics.
 */
export function resolveSessionPricing(model: string): LLMPricing | undefined {
  // A `[1m]` context-lane hint is not part of the model's identity (the
  // route tables are keyed without it).
  const id = splitContextWindowHint(model).id
  const ref = tryParseModelRef(normalizeRouterPrefixedId(id))
  if (ref && (WIDENING_ROUTES as readonly string[]).includes(ref.route)) {
    const pricing = resolveLlmModelRoute(ref)?.pricing
    // A variable-priced route's 0/0 rates are placeholders, not free pricing.
    if (pricing?.variablePricing === true) return undefined
    // The HF route branch falls back to the catalogue's DEFAULT_PRICING when
    // none of a model's live providers publishes a price — a placeholder, not
    // a price. Report that as unpriced rather than a made-up figure.
    if (
      ref.route === "huggingface" &&
      pricing !== undefined &&
      pricing.inputPer1M === DEFAULT_PRICING.inputPer1M &&
      pricing.outputPer1M === DEFAULT_PRICING.outputPer1M
    ) {
      return undefined
    }
    return pricing
  }
  const pricing = resolvePricing(model)
  return pricing?.variablePricing === true ? undefined : pricing
}

/**
 * The model id to price a session under. A session billed through the
 * Hugging Face router prices per model/provider from the HF route table
 * (`<model>@huggingface`), never by substring-matching the bare HF id onto a
 * direct-vendor row.
 */
export function pricingModelId(model: string, gateway?: string): string {
  if (gateway === "huggingface" && !model.includes("@")) return `${model}@huggingface`
  return model
}

/** Pricing resolver for a session billed through `gateway` (see {@link pricingModelId}). */
export function pricingResolverFor(gateway?: string): PricingResolver {
  return model => resolveSessionPricing(pricingModelId(model, gateway))
}

const defaultResolver: PricingResolver = model => resolveSessionPricing(model)

/** Cost of `tokens` at `pricePer1M` USD/1M tokens. */
function tokenCost(tokens: number | undefined, pricePer1M: number): number {
  return tokens === undefined ? 0 : (tokens * pricePer1M) / 1_000_000
}

/** What the account pays for `costUsd` of value under `billing`. */
export function paidCostFor(
  billing: UsageBilling | undefined,
  costUsd: number | undefined,
): number | undefined {
  // Flat-rate / free: the account pays nothing per token regardless of the
  // API-price value (or whether we could compute one).
  if (billing === "subscription" || billing === "free") return 0
  if (costUsd === undefined || billing === undefined) return undefined
  if (billing === "api-key") return costUsd
  return undefined
}

function resolveBilling(input: UsageComputeInput): UsageBilling | undefined {
  // "unknown" means "not determined" — don't let it mask a known subscription.
  if (input.billing && input.billing !== "unknown") return input.billing
  if (input.subscriptionAuth) return "subscription"
  return undefined
}

function projectOutputComposition(input: {
  tokensOut?: number
  reasoningTokens?: number
  outputIncludesReasoning?: boolean
}): Pick<SessionUsage, "outputIncludesReasoning" | "textTokens"> {
  const { tokensOut, reasoningTokens, outputIncludesReasoning } = input
  let textTokens: number | undefined
  if (tokensOut !== undefined) {
    if (outputIncludesReasoning === false) textTokens = tokensOut
    if (outputIncludesReasoning === true && reasoningTokens !== undefined && reasoningTokens <= tokensOut) {
      textTokens = tokensOut - reasoningTokens
    }
  }
  return {
    ...(outputIncludesReasoning !== undefined ? { outputIncludesReasoning } : {}),
    ...(textTokens !== undefined ? { textTokens } : {}),
  }
}

/** `tokens` per second over `wallMs`, rounded to one decimal. Undefined when
 *  either side is missing or empty: an unmeasurable rate is omitted, never 0. */
function perSecond(tokens: number | undefined, wallMs: number | undefined): number | undefined {
  if (tokens === undefined || wallMs === undefined) return undefined
  if (!(tokens > 0) || !(wallMs > 0)) return undefined
  return Math.round((tokens * 1000) / wallMs * 10) / 10
}

/** `part` as a share of `whole`, rounded to three decimals. Undefined when
 *  `whole` is missing or zero (a share of nothing is not 0%). */
function share(part: number | undefined, whole: number | undefined): number | undefined {
  if (part === undefined || whole === undefined || !(whole > 0)) return undefined
  return Math.round((part / whole) * 1000) / 1000
}

/**
 * Turn cumulative timing counters into the throughput block. The one place
 * that divides tokens by wall time, so a session's counters and a window's
 * sums agree by construction.
 *
 * Returns `undefined` when nothing was measured: a rate needs both its tokens
 * and its wall, and a wall with no tokens behind it is an empty measurement,
 * not a slow one.
 */
export function speedFromCounters(c: SpeedCounters): SessionSpeed | undefined {
  const outputTokensPerSec = perSecond(c.genWallTokens, c.genWallMs)
  const textTokensPerSec = perSecond(c.textWallTokens, c.textWallMs)
  const reasoningTokensPerSec = perSecond(c.reasoningWallTokens, c.reasoningWallMs)
  const genShare = share(c.genWallMs, c.durationMs)
  // Visible-output denominator: reasoning is inside `tokensOut` for providers
  // that bill it as output (see `projectOutputComposition`), so coverage has to
  // take it back out before dividing. A caller that already summed each
  // session's own visible count passes it straight in.
  const textCoverage = share(
    c.textWallTokens,
    c.textTokens ?? projectOutputComposition(c).textTokens,
  )
  const reasoningCoverage = share(c.reasoningWallTokens, c.reasoningTokens)
  const speed: SessionSpeed = {
    ...(outputTokensPerSec !== undefined ? { outputTokensPerSec } : {}),
    ...(textTokensPerSec !== undefined ? { textTokensPerSec } : {}),
    ...(reasoningTokensPerSec !== undefined ? { reasoningTokensPerSec } : {}),
    ...(genShare !== undefined ? { genShare } : {}),
    ...(c.genWallMs !== undefined && c.genWallMs > 0 ? { genWallMs: c.genWallMs } : {}),
    ...(c.textWallMs !== undefined && c.textWallMs > 0 ? { textWallMs: c.textWallMs } : {}),
    ...(c.reasoningWallMs !== undefined && c.reasoningWallMs > 0
      ? { reasoningWallMs: c.reasoningWallMs }
      : {}),
    ...(textCoverage !== undefined ? { textCoverage } : {}),
    ...(reasoningCoverage !== undefined ? { reasoningCoverage } : {}),
  }
  return Object.keys(speed).length > 0 ? speed : undefined
}

/** Tokens per second over one generation's own boundaries. Undefined when a
 *  boundary or the token count is missing, or the gap is empty: a rate that
 *  was not measured must not read as 0. */
function generationRate(
  tokens: number | undefined,
  from: number | undefined,
  to: number | undefined,
): number | undefined {
  if (tokens === undefined || from === undefined || to === undefined) return undefined
  const width = to - from
  if (!(tokens > 0) || !(width > 0)) return undefined
  return Math.round((tokens * 1000) / width * 10) / 10
}

/** The visible-output count of one generation, by the same rule the writer
 *  records `textTokens` with. Undefined when the generation cannot say. */
function visibleTokensOfGeneration(g: GenerationUsage): number | undefined {
  if (g.outputIncludesReasoning === false) return g.tokensOut
  if (g.outputIncludesReasoning === true && g.reasoningTokens !== undefined && g.tokensOut !== undefined) {
    if (g.reasoningTokens > g.tokensOut) return undefined
    return g.tokensOut - g.reasoningTokens
  }
  return undefined
}

function medianOf(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const value =
    sorted.length % 2 === 1 ? sorted[mid]! : ((sorted[mid - 1]! + sorted[mid]!) / 2)
  return Math.round(value * 10) / 10
}

/** Nearest-rank p90: the smallest value at or above the 90th percentile. No
 *  interpolation — an interpolated p90 invents a rate no generation ran at. */
function p90Of(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(sorted.length * 0.9)))
  return sorted[rank - 1]
}

/**
 * Median and p90 of the per-generation rates, from a harness's own generation
 * records. Returns `undefined` when no generation could be timed at all, and
 * omits a rate no generation measured — never a 0.
 */
export function generationSpeedStats(
  generations: readonly GenerationUsage[] | undefined,
): GenerationSpeedStats | undefined {
  if (generations === undefined || generations.length === 0) return undefined
  const output: number[] = []
  const text: number[] = []
  const reasoning: number[] = []
  for (const g of generations) {
    const out = generationRate(g.tokensOut, g.startedAtMs, g.finishedAtMs)
    if (out !== undefined) output.push(out)
    const visible = visibleTokensOfGeneration(g)
    const t = generationRate(visible, g.firstTextAtMs, g.lastTextAtMs)
    if (t !== undefined) text.push(t)
    const r = generationRate(g.reasoningTokens, g.firstReasoningAtMs, g.lastReasoningAtMs)
    if (r !== undefined) reasoning.push(r)
  }
  const stats: GenerationSpeedStats = { generations: generations.length }
  const outputMedian = medianOf(output)
  const outputP90 = p90Of(output)
  const textMedian = medianOf(text)
  const textP90 = p90Of(text)
  const reasoningMedian = medianOf(reasoning)
  const reasoningP90 = p90Of(reasoning)
  if (outputMedian !== undefined) stats.outputTokensPerSecMedian = outputMedian
  if (outputP90 !== undefined) stats.outputTokensPerSecP90 = outputP90
  if (textMedian !== undefined) stats.textTokensPerSecMedian = textMedian
  if (textP90 !== undefined) stats.textTokensPerSecP90 = textP90
  if (reasoningMedian !== undefined) stats.reasoningTokensPerSecMedian = reasoningMedian
  if (reasoningP90 !== undefined) stats.reasoningTokensPerSecP90 = reasoningP90
  return stats
}

/**
 * Decide a session's usage snapshot + cost source from the raw signals.
 *
 * Priority: an adapter-reported cost wins; else price the tokens against the
 * catalog; else `none`. Never fabricates a price for an unpriced model.
 */
export function deriveSessionUsage(
  input: UsageComputeInput,
  resolve: PricingResolver = defaultResolver,
): SessionUsage {
  // Re-validated here, not just at usage_update ingestion: a rejected
  // ingress update leaves whatever was already on the descriptor in place
  // rather than clearing it, so a stale out-of-window value written before
  // that guard existed (or reloaded from a pre-guard persisted snapshot)
  // can still reach this call at a session's exit-time recap. Same
  // reasoning as `plausibleContextUsed`'s own doc comment — drop, don't
  // clamp.
  const contextUsed = plausibleContextUsed(input.contextSize, input.contextUsed)
  const base: Omit<SessionUsage, "source" | "costUsd"> = {
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.tokensIn !== undefined ? { tokensIn: input.tokensIn } : {}),
    ...(input.tokensOut !== undefined ? { tokensOut: input.tokensOut } : {}),
    ...pickUsageDetail(input),
    ...projectOutputComposition(input),
    ...(input.contextSize !== undefined ? { contextSize: input.contextSize } : {}),
    ...(contextUsed !== undefined ? { contextUsed } : {}),
  }
  const billing = resolveBilling(input)
  const withBilling = (costUsd: number | undefined): Pick<SessionUsage, "billing" | "paidCostUsd"> => {
    const paidCostUsd = paidCostFor(billing, costUsd)
    return {
      ...(billing !== undefined ? { billing } : {}),
      ...(paidCostUsd !== undefined ? { paidCostUsd } : {}),
    }
  }

  // 1. Adapter reported a cost directly — authoritative.
  if (input.adapterCostUsd !== undefined) {
    return { ...base, costUsd: input.adapterCostUsd, source: "adapter", ...withBilling(input.adapterCostUsd) }
  }

  // 2. We have token counts — price them against the in-repo catalog.
  const hasTokens =
    input.tokensIn !== undefined ||
    input.tokensOut !== undefined ||
    input.cacheReadTokens !== undefined ||
    input.cacheWriteTokens !== undefined
  if (hasTokens) {
    const basePricing = input.model !== undefined ? resolve(input.model) : undefined
    if (!basePricing || basePricing.variablePricing === true) {
      // Model absent from the catalog, or variable-priced (0/0 placeholders):
      // surface the tokens, but NEVER invent a dollar figure.
      return { ...base, source: "no-pricing", ...withBilling(undefined) }
    }
    // Prompt-length tiered models (Claude Haiku 5.5: 5x over 100k) are
    // billed per request by that request's prompt length. The counts here
    // are session-cumulative, so the only per-request signal is
    // `contextUsed` — the latest request's prompt occupancy — and the whole
    // session is priced at ITS tier: exact for a session that stayed on one
    // side of the threshold, an approximation for one that crossed it.
    // Without `contextUsed`, the base tier.
    const pricing =
      contextUsed !== undefined ? selectPricingTier(basePricing, contextUsed) : basePricing
    // Cache tokens are priced off the input rate with the catalog's
    // multipliers (default 1, i.e. no discount) — they're disjoint from
    // `tokensIn`, so this adds, never double counts.
    const costUsd =
      tokenCost(input.tokensIn, pricing.inputPer1M) +
      tokenCost(input.tokensOut, pricing.outputPer1M) +
      tokenCost(input.cacheReadTokens, pricing.inputPer1M * (pricing.cacheReadMultiplier ?? 1)) +
      tokenCost(input.cacheWriteTokens, pricing.inputPer1M * (pricing.cacheWriteMultiplier ?? 1))
    return { ...base, costUsd, source: "computed", ...withBilling(costUsd) }
  }

  // 3. Neither cost nor tokens — nothing measured.
  return { ...base, source: "none", ...withBilling(undefined) }
}

/** Descriptor-shaped fields `projectSessionUsage` reads. */
export interface UsageDescriptorFields
  extends Omit<UsageDetail, "turns"> {
  model?: string
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  outputIncludesReasoning?: boolean
  contextSize?: number
  contextUsed?: number
  usageSource?: UsageSource
  billing?: UsageBilling
  paidCostUsd?: number
  /** Surfaced as `turns`. */
  turnsCompleted?: number
}

/**
 * Project a session descriptor's persisted usage fields into the
 * `session_usage` response shape. Omits absent fields; defaults an
 * unstamped `usageSource` to `"none"`.
 */
export function projectSessionUsage(desc: UsageDescriptorFields): SessionUsage {
  // Same re-validation as `deriveSessionUsage`, for the same reason: this
  // formats a descriptor that may have been reloaded from a persisted
  // snapshot written before `plausibleContextUsed` existed — a session
  // that's already dead never gets a fresh usage_update to self-correct
  // it, so a stale out-of-window value would otherwise surface forever.
  const contextUsed = plausibleContextUsed(desc.contextSize, desc.contextUsed)
  const speed = projectSessionSpeed(desc)
  return {
    ...(desc.model !== undefined ? { model: desc.model } : {}),
    ...(desc.costUsd !== undefined ? { costUsd: desc.costUsd } : {}),
    ...(desc.tokensIn !== undefined ? { tokensIn: desc.tokensIn } : {}),
    ...(desc.tokensOut !== undefined ? { tokensOut: desc.tokensOut } : {}),
    ...projectOutputComposition(desc),
    ...pickUsageDetail({ ...desc, turns: desc.turnsCompleted }),
    ...(speed !== undefined ? { speed } : {}),
    ...(desc.contextSize !== undefined ? { contextSize: desc.contextSize } : {}),
    ...(contextUsed !== undefined ? { contextUsed } : {}),
    source: desc.usageSource ?? "none",
    ...(desc.billing !== undefined ? { billing: desc.billing } : {}),
    ...(desc.paidCostUsd !== undefined ? { paidCostUsd: desc.paidCostUsd } : {}),
  }
}

/**
 * The `speed` block of a session descriptor: how fast its model generated, and
 * how much of the turn it spent generating rather than running tools or
 * waiting. Sessions recorded before the daemon timed its turns carry no
 * counters, so they get no block — never a zero rate.
 */
export function projectSessionSpeed(desc: UsageDescriptorFields): SessionSpeed | undefined {
  return speedFromCounters(desc)
}
