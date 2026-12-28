/**
 * The batch cost guard: a high estimate before any provider call, a refusal
 * when the estimate passes the caller's ceiling or the model has no published
 * batch rate, and the real cost from the returned token usage at the batch
 * tariff. Every price comes from `@agentproto/model-catalog` at call time —
 * no tariff is copied into this file.
 */

import { calculateLLMCost } from "@agentproto/model-catalog"
import { resolveBatchPricing } from "@agentproto/model-catalog/llm"
import type { BatchRequest, BatchResult } from "@agentproto/batch"
import type { BatchServiceFailure } from "./types.js"

/** Conservative characters-per-token ratio for the high estimate (English
 *  prose runs about 4 chars/token; 3 over-estimates rather than under). */
export const ESTIMATE_CHARS_PER_TOKEN = 3
/** Fixed per-request overhead added to the input estimate (role/framing tokens). */
export const ESTIMATE_REQUEST_OVERHEAD_TOKENS = 16

export interface BatchModelEstimate {
  model: string
  requestCount: number
  inputTokens: number
  outputTokens: number
  costUsd: number
}

export interface BatchCostEstimate {
  estimatedCostUsd: number
  /** Models with no published batch price; their requests contribute no estimate. */
  unpricedModels: string[]
  byModel: BatchModelEstimate[]
}

export type BatchCostGuardFailure = Pick<BatchServiceFailure, "ok" | "error" | "message"> & {
  estimatedCostUsd?: number
  maxCostUsd?: number
  models?: string[]
}

export type BatchCostGuardResult =
  | { ok: true; estimatedCostUsd: number; estimate: BatchCostEstimate }
  | BatchCostGuardFailure

function textualSize(value: unknown): number {
  if (typeof value === "string") return value.length
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + textualSize(item), 0)
  if (value !== null && typeof value === "object") {
    return Object.values(value).reduce((sum: number, item) => sum + textualSize(item), 0)
  }
  return 0
}

/** High input-token estimate from the request text (all string leaf values of
 *  the Messages body: system, messages, tools). Deliberately generous. */
export function estimateInputTokens(request: BatchRequest): number {
  const body = request.body
  const chars = textualSize({ system: body.system, messages: body.messages, tools: body.tools, tool_choice: body.tool_choice })
  return Math.ceil(chars / ESTIMATE_CHARS_PER_TOKEN) + ESTIMATE_REQUEST_OVERHEAD_TOKENS
}

function batchPriced(model: string): boolean {
  try {
    return resolveBatchPricing(model) !== undefined
  } catch {
    return false
  }
}

/** Estimate the full cost of a batch at published batch rates: input from the
 *  text size, output counted at each request's `max_tokens`. */
export function estimateBatchCost(requests: readonly BatchRequest[]): BatchCostEstimate {
  const byModelMap = new Map<string, BatchModelEstimate>()
  const unpriced = new Set<string>()
  for (const request of requests) {
    const model = request.body.model
    if (!batchPriced(model)) {
      unpriced.add(model)
      continue
    }
    const inputTokens = estimateInputTokens(request)
    const outputTokens = Math.max(0, request.body.max_tokens)
    let costUsd: number
    try {
      costUsd = calculateLLMCost(model, { inputTokens, outputTokens }, { billing: "batch" }).baseCostUsd
    } catch {
      unpriced.add(model)
      continue
    }
    const entry = byModelMap.get(model) ?? { model, requestCount: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }
    entry.requestCount += 1
    entry.inputTokens += inputTokens
    entry.outputTokens += outputTokens
    entry.costUsd += costUsd
    byModelMap.set(model, entry)
  }
  const byModel = [...byModelMap.values()]
  return {
    estimatedCostUsd: byModel.reduce((sum, entry) => sum + entry.costUsd, 0),
    unpricedModels: [...unpriced],
    byModel,
  }
}

/** Apply the guard: refuse an unpriced route by default, then refuse an
 *  estimate above the ceiling. `maxCostUsd` is the last allowed dollar
 *  (estimate exactly at the ceiling is accepted). */
export function guardBatchCost(input: {
  requests: readonly BatchRequest[]
  maxCostUsd: number
  allowUnpriced?: boolean
}): BatchCostGuardResult {
  if (!Number.isFinite(input.maxCostUsd) || input.maxCostUsd < 0) {
    return {
      ok: false,
      error: "invalid_input",
      message: "maxCostUsd must be a non-negative finite dollar amount.",
    }
  }
  const estimate = estimateBatchCost(input.requests)
  if (estimate.unpricedModels.length > 0 && input.allowUnpriced !== true) {
    return {
      ok: false,
      error: "unpriced_route",
      message:
        `No published batch price for model(s) ${estimate.unpricedModels.map(m => `"${m}"`).join(", ")}; ` +
        `refusing to submit without an estimate. Pass allowUnpriced: true to override.`,
      estimatedCostUsd: estimate.estimatedCostUsd,
      maxCostUsd: input.maxCostUsd,
      models: estimate.unpricedModels,
    }
  }
  if (estimate.estimatedCostUsd > input.maxCostUsd) {
    return {
      ok: false,
      error: "cost_ceiling",
      message:
        `Estimated batch cost $${estimate.estimatedCostUsd.toFixed(6)} exceeds the ceiling ` +
        `$${input.maxCostUsd.toFixed(6)}; nothing was submitted.`,
      estimatedCostUsd: estimate.estimatedCostUsd,
      maxCostUsd: input.maxCostUsd,
    }
  }
  return { ok: true, estimatedCostUsd: estimate.estimatedCostUsd, estimate }
}

export interface BatchActualCost {
  costUsd: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  models: string[]
  /** Succeeded results carrying a message (the usage basis). */
  resultCount: number
}

/** Real cost from the usage the provider returned, at the batch tariff. One
 *  calculation per result so prompt tiers apply to each request's own size. */
export function actualBatchCost(
  results: readonly BatchResult[],
  requests: readonly BatchRequest[] = [],
): BatchActualCost {
  const requestedModel = new Map(requests.map(request => [request.customId, request.body.model]))
  const models = new Set<string>()
  let costUsd = 0
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let resultCount = 0
  for (const result of results) {
    if (result.outcome !== "succeeded" || !result.message) continue
    resultCount += 1
    const usage = result.message.usage
    const input = usage.input_tokens ?? 0
    const output = usage.output_tokens ?? 0
    const cacheRead = usage.cache_read_input_tokens ?? 0
    const cacheWrite = usage.cache_creation_input_tokens ?? 0
    inputTokens += input
    outputTokens += output
    cacheReadTokens += cacheRead
    cacheWriteTokens += cacheWrite
    const requested = requestedModel.get(result.customId)
    const candidates = [result.message.model, requested].filter((value): value is string => typeof value === "string" && value.length > 0)
    const model = candidates.find(candidate => batchPriced(candidate)) ?? candidates[0]
    if (!model) continue
    models.add(model)
    try {
      costUsd += calculateLLMCost(
        model,
        {
          inputTokens: input,
          outputTokens: output,
          ...(cacheRead > 0 ? { cacheReadInputTokens: cacheRead } : {}),
          ...(cacheWrite > 0 ? { cacheCreationInputTokens: cacheWrite } : {}),
        },
        { billing: "batch" },
      ).baseCostUsd
    } catch {
      // Unpriced model accepted through allowUnpriced: tokens still count.
    }
  }
  return {
    costUsd,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    models: [...models],
    resultCount,
  }
}
