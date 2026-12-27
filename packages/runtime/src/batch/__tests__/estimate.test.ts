import { describe, expect, it } from "vitest"
import { calculateLLMCost } from "@agentproto/model-catalog"
import type { BatchRequest, BatchResult } from "@agentproto/batch"
import {
  actualBatchCost,
  estimateBatchCost,
  estimateInputTokens,
  guardBatchCost,
} from "../estimate.js"

function request(customId: string, model = "gpt-4o", text = "classify this paragraph", maxTokens = 100): BatchRequest {
  return {
    customId,
    body: {
      model,
      max_tokens: maxTokens,
      messages: [{ role: "user", content: text }],
    },
  }
}

describe("batch cost estimation", () => {
  it("estimates input from text size (high) and output at max_tokens", () => {
    const req = request("a", "gpt-4o", "x".repeat(300), 120)
    const input = estimateInputTokens(req)
    expect(input).toBeGreaterThanOrEqual(100)
    const estimate = estimateBatchCost([req])
    expect(estimate.unpricedModels).toEqual([])
    expect(estimate.estimatedCostUsd).toBeCloseTo(
      calculateLLMCost("gpt-4o", { inputTokens: input, outputTokens: 120 }, { billing: "batch" }).baseCostUsd,
      12,
    )
  })

  it("refuses a route with no published batch price unless allowUnpriced is set", () => {
    const requests = [request("a", "openai/gpt-4o")]
    const estimate = estimateBatchCost(requests)
    expect(estimate.unpricedModels).toEqual(["openai/gpt-4o"])
    expect(guardBatchCost({ requests, maxCostUsd: 100 })).toMatchObject({
      ok: false,
      error: "unpriced_route",
      models: ["openai/gpt-4o"],
    })
    expect(guardBatchCost({ requests, maxCostUsd: 100, allowUnpriced: true })).toMatchObject({ ok: true })
  })

  it("refuses an estimate above the ceiling and accepts one at the ceiling", () => {
    const requests = [request("a")]
    const estimate = estimateBatchCost(requests).estimatedCostUsd
    expect(estimate).toBeGreaterThan(0)
    const over = guardBatchCost({ requests, maxCostUsd: estimate / 2 })
    expect(over).toMatchObject({
      ok: false,
      error: "cost_ceiling",
      maxCostUsd: estimate / 2,
    })
    if (over.ok) throw new Error("expected refusal")
    expect(over.estimatedCostUsd).toBeCloseTo(estimate, 12)
    expect(guardBatchCost({ requests, maxCostUsd: estimate }).ok).toBe(true)
  })

  it("prices real usage at the batch tariff, not the standard tariff", () => {
    const result: BatchResult = {
      customId: "a",
      outcome: "succeeded",
      message: {
        content: [{ type: "text", text: "ok" }],
        model: "gpt-4o",
        usage: { input_tokens: 1000, output_tokens: 500 },
      },
    }
    const actual = actualBatchCost([result], [request("a")])
    const batchExpected = calculateLLMCost("gpt-4o", { inputTokens: 1000, outputTokens: 500 }, { billing: "batch" }).baseCostUsd
    const standard = calculateLLMCost("gpt-4o", { inputTokens: 1000, outputTokens: 500 }).baseCostUsd
    expect(actual.costUsd).toBeCloseTo(batchExpected, 12)
    expect(standard).toBeGreaterThan(actual.costUsd)
    expect(actual).toMatchObject({ inputTokens: 1000, outputTokens: 500, resultCount: 1 })
  })
})
