import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { readdirSync, readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  newBatchId,
  normalizeBatchStatus,
  type BatchCapabilities,
  type BatchCounts,
  type BatchDriver,
  type BatchHandle,
  type BatchRequest,
  type BatchResult,
  type BatchState,
  type BatchStatus,
} from "@agentproto/batch"
import type { AuthProfile } from "@agentproto/auth"
import { calculateLLMCost } from "@agentproto/model-catalog"
import { resetUsageJournalState } from "../../accounts/usage-journal.js"
import {
  readUsageJournalSessions,
  resetUsageJournalReadCache,
} from "../../accounts/usage-journal-read.js"
import { rollupUsage } from "../../accounts/usage-rollup.js"
import { BatchService } from "../service.js"

const DAY_MS = 24 * 60 * 60 * 1000

function profile(): AuthProfile {
  return {
    id: "p-openai",
    endpoint: "openai",
    method: "api-key",
    credentialRef: "cred-ref",
  } as AuthProfile
}

function request(customId: string, model = "gpt-4o", maxTokens = 64): BatchRequest {
  return {
    customId,
    body: {
      model,
      max_tokens: maxTokens,
      messages: [{ role: "user", content: `question ${customId}` }],
    },
  }
}

function succeeded(customId: string, model = "gpt-4o", input = 10, output = 5): BatchResult {
  return {
    customId,
    outcome: "succeeded",
    message: {
      content: [{ type: "text", text: `answer ${customId}` }],
      model,
      usage: { input_tokens: input, output_tokens: output },
    },
  }
}

class SimDriver implements BatchDriver {
  readonly id = "sim"
  readonly capabilities: BatchCapabilities = {
    native: true,
    discountMultiplier: 0.5,
    windowMs: DAY_MS,
    modelPerBatch: false,
    cancellation: "supported",
    list: false,
    webhook: false,
    structuredOutput: false,
  }
  readonly batches: Array<{ handle: BatchHandle; requests: BatchRequest[]; state: BatchState; results: BatchResult[] }> = []
  submitCalls = 0

  async submit(requests: readonly BatchRequest[]): Promise<BatchHandle> {
    this.submitCalls += 1
    const handle: BatchHandle = {
      version: 1,
      id: newBatchId(),
      driver: this.id,
      provider: { batchIds: [`sim_${this.submitCalls}`] },
      createdAt: new Date().toISOString(),
      requestCount: requests.length,
      customIds: requests.map(r => r.customId),
      models: Array.from(new Set(requests.map(r => r.body.model))),
    }
    this.batches.push({ handle, requests: [...requests], state: "in_progress", results: [] })
    return handle
  }

  private find(handle: BatchHandle) {
    const batch = this.batches.find(b => b.handle.provider.batchIds[0] === handle.provider.batchIds[0])
    if (!batch) throw new Error(`unknown simulated batch ${handle.id}`)
    return batch
  }

  complete(index: number, results: BatchResult[]): void {
    const batch = this.batches[index]!
    batch.results = results
    batch.state = "ended"
  }

  async status(handle: BatchHandle): Promise<BatchStatus> {
    const batch = this.find(handle)
    const counts: BatchCounts = {
      processing: batch.state === "ended" ? 0 : batch.requests.length,
      succeeded: batch.results.filter(r => r.outcome === "succeeded").length,
      errored: batch.results.filter(r => r.outcome === "errored").length,
      canceled: batch.results.filter(r => r.outcome === "canceled").length,
      expired: batch.results.filter(r => r.outcome === "expired").length,
    }
    return normalizeBatchStatus({ state: batch.state, counts })
  }

  async *results(handle: BatchHandle): AsyncIterable<BatchResult> {
    const batch = this.find(handle)
    if (batch.state !== "ended" && batch.state !== "failed") return
    for (const result of batch.results) yield result
  }

  async cancel(handle: BatchHandle): Promise<void> {
    const batch = this.find(handle)
    batch.results = batch.requests.map(r => ({ customId: r.customId, outcome: "canceled" as const }))
    batch.state = "ended"
  }
}

function serviceWith(stateDir: string, driver: SimDriver): BatchService {
  return new BatchService({
    stateDir,
    getProfile: async () => profile(),
    createDriver: () => ({ ok: true, driver }),
    pollIntervalMs: 60_000,
  })
}

function input(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requests: [request("a"), request("b")],
    profileRef: "p-openai",
    onComplete: { kind: "inbox", sessionId: "sess_caller" },
    maxCostUsd: 10,
    ...over,
  }
}

describe("batch cost guard in the service", () => {
  let stateDir: string
  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), "batch-cost-"))
    resetUsageJournalState()
  })
  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true })
  })

  it("refuses a submission without maxCostUsd, with no job and no driver call", async () => {
    const driver = new SimDriver()
    const service = serviceWith(stateDir, driver)
    const { maxCostUsd: _drop, ...withoutCeiling } = input()
    const res = await service.submit(withoutCeiling)
    expect(res).toMatchObject({ ok: false, error: "invalid_input" })
    expect(driver.submitCalls).toBe(0)
    const list = await service.listJobs()
    expect(list.ok && list.jobs).toEqual([])
    await service.stop()
  })

  it("refuses an estimate above the ceiling with both amounts and zero driver calls", async () => {
    const driver = new SimDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(input({ maxCostUsd: 0.000001 }))
    expect(res).toMatchObject({ ok: false, error: "cost_ceiling", maxCostUsd: 0.000001 })
    if (res.ok) throw new Error("expected refusal")
    expect(res.estimatedCostUsd).toBeGreaterThan(0.000001)
    expect(driver.submitCalls).toBe(0)
    const list = await service.listJobs()
    expect(list.ok && list.jobs).toEqual([])
    await service.stop()
  })

  it("refuses an unpriced model by name by default", async () => {
    const driver = new SimDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(input({ requests: [request("a", "openai/gpt-4o")], maxCostUsd: 100 }))
    expect(res).toMatchObject({ ok: false, error: "unpriced_route", models: ["openai/gpt-4o"] })
    expect(driver.submitCalls).toBe(0)
    const list = await service.listJobs()
    expect(list.ok && list.jobs).toEqual([])
    await service.stop()
  })

  it("accepts an unpriced model only with allowUnpriced: true", async () => {
    const driver = new SimDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(
      input({ requests: [request("a", "openai/gpt-4o")], maxCostUsd: 100, allowUnpriced: true }),
    )
    expect(res.ok).toBe(true)
    expect(driver.submitCalls).toBe(1)
    await service.stop()
  })

  it("writes one journal line with billing batch and the batch-tariff amount on completion", async () => {
    const driver = new SimDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(input({ requests: [request("a")] }))
    if (!res.ok) throw new Error(res.message)
    driver.complete(0, [succeeded("a", "gpt-4o", 1000, 500)])
    await service.pollOnce()
    const expected = calculateLLMCost("gpt-4o", { inputTokens: 1000, outputTokens: 500 }, { billing: "batch" }).baseCostUsd
    const standard = calculateLLMCost("gpt-4o", { inputTokens: 1000, outputTokens: 500 }).baseCostUsd
    const status = await service.status(res.jobId)
    expect(status).toMatchObject({ ok: true, job: { state: "completed", actualCostUsd: expected } })
    expect(standard).toBeGreaterThan(expected)

    const usageDir = join(process.env.HOME!, ".agentproto", "usage")
    const files = readdirSync(usageDir).filter(name => /^records-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    expect(files).toHaveLength(1)
    const lines = readFileSync(join(usageDir, files[0]!), "utf8")
      .split("\n")
      .filter(line => line.trim() !== "")
      .map(line => JSON.parse(line) as Record<string, unknown>)
    const record = lines.find(line => line.batchJobId === res.jobId)
    expect(record).toMatchObject({ billing: "batch", source: "batch", batchJobId: res.jobId, model: "gpt-4o" })
    const usage = record!.usage as { costUsd: string; tokensIn: number; tokensOut: number }
    expect(Number(usage.costUsd)).toBeCloseTo(expected, 12)
    expect(usage.tokensIn).toBe(1000)
    expect(usage.tokensOut).toBe(500)
    await service.stop()
  })

  it("journals a batch line the journal reader and the rollup can both see", async () => {
    const driver = new SimDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(input({ requests: [request("a")] }))
    if (!res.ok) throw new Error(res.message)
    driver.complete(0, [succeeded("a", "gpt-4o", 1000, 500)])
    await service.pollOnce()
    const expected = calculateLLMCost("gpt-4o", { inputTokens: 1000, outputTokens: 500 }, { billing: "batch" }).baseCostUsd

    resetUsageJournalReadCache()
    const read = await readUsageJournalSessions()
    // A batch line is a real record: not a torn write, and readable as one.
    expect(read.skipped).toBe(0)
    const session = read.sessions.get(res.jobId)
    expect(session?.snapshots).toHaveLength(1)
    expect(session?.snapshots[0]).toMatchObject({
      source: "batch",
      billing: "batch",
      model: "gpt-4o",
      costUsd: expected,
    })

    const rollup = rollupUsage(
      [{ sessionId: res.jobId, snapshots: session!.snapshots }],
      { window: "24h", nowMs: Date.now() },
    )
    expect(rollup.sessionsConsidered).toBe(1)
    expect(rollup.total.spentUsd).toBeCloseTo(expected, 12)
    await service.stop()
  })

  it("omits the model on a journal line for a batch spanning several models", async () => {
    const driver = new SimDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(
      input({ requests: [request("a", "gpt-4o"), request("b", "gpt-4o-mini")] }),
    )
    if (!res.ok) throw new Error(res.message)
    driver.complete(0, [succeeded("a", "gpt-4o"), succeeded("b", "gpt-4o-mini")])
    await service.pollOnce()

    const usageDir = join(process.env.HOME!, ".agentproto", "usage")
    const files = readdirSync(usageDir).filter(name => /^records-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    const lines = files.flatMap(name =>
      readFileSync(join(usageDir, name), "utf8")
        .split("\n")
        .filter(line => line.trim() !== "")
        .map(line => JSON.parse(line) as Record<string, unknown>),
    )
    const record = lines.find(line => line.batchJobId === res.jobId)
    // No single model to name, and never a comma-joined key in the rollup.
    expect(record).toBeDefined()
    expect(record!.model).toBeUndefined()
    await service.stop()
  })

  it("refuses and signals an expired resubmission that would pass the remaining ceiling", async () => {
    const driver = new SimDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(input({ requests: [request("done"), request("late")], maxCostUsd: 1 }))
    if (!res.ok) throw new Error(res.message)
    // Actual spend of the first item eats the whole ceiling.
    driver.complete(0, [
      succeeded("done", "gpt-4o", 1_000_000, 1_000_000),
      { customId: "late", outcome: "expired" },
    ])
    await service.pollOnce()
    expect(driver.submitCalls).toBe(1)
    const status = await service.status(res.jobId)
    expect(status).toMatchObject({
      ok: true,
      job: {
        state: "completed",
        counts: { succeeded: 1, expired: 1 },
        resubmitRefusal: { code: "cost_ceiling", remainingUsd: 0 },
      },
    })
    if (!status.ok) throw new Error(status.message)
    expect(status.job.resubmitRefusal!.estimatedCostUsd).toBeGreaterThan(0)
    expect(status.job.missingCustomIds).toEqual(["late"])
    await service.stop()
  })
})
