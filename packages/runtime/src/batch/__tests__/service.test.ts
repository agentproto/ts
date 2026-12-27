import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  BatchUnsupportedError,
  BatchValidationError,
  newBatchId,
  openrouterBatchDriver,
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
import { BatchService } from "../service.js"

const DAY_MS = 24 * 60 * 60 * 1000

function profile(over: Partial<AuthProfile> = {}): AuthProfile {
  return {
    id: "p-api",
    endpoint: "anthropic",
    method: "api-key",
    credentialRef: "cred-ref",
    ...over,
  } as AuthProfile
}

function request(customId: string, model = "claude-sonnet-5"): BatchRequest {
  return {
    customId,
    body: {
      model,
      max_tokens: 64,
      messages: [{ role: "user", content: `question ${customId}` }],
    },
  }
}

function succeeded(customId: string, inputTokens = 10, outputTokens = 5): BatchResult {
  return {
    customId,
    outcome: "succeeded",
    message: {
      content: [{ type: "text", text: `answer ${customId}` }],
      model: "claude-sonnet-5",
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    },
  }
}

interface SimBatch {
  handle: BatchHandle
  requests: BatchRequest[]
  state: BatchState
  results: BatchResult[]
}

/** A provider-free driver: tests flip a batch to ended and decide its results. */
class SimulatedDriver implements BatchDriver {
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
  readonly batches: SimBatch[] = []
  submitCalls = 0
  cancelUnsupported = false
  submitError: Error | undefined
  cancelCalls = 0

  async submit(requests: readonly BatchRequest[]): Promise<BatchHandle> {
    this.submitCalls += 1
    if (this.submitError) throw this.submitError
    const providerId = `sim_${this.submitCalls}`
    const handle: BatchHandle = {
      version: 1,
      id: newBatchId(),
      driver: this.id,
      provider: { batchIds: [providerId] },
      createdAt: new Date().toISOString(),
      requestCount: requests.length,
      customIds: requests.map(r => r.customId),
      models: Array.from(new Set(requests.map(r => r.body.model))),
    }
    this.batches.push({ handle, requests: [...requests], state: "in_progress", results: [] })
    return handle
  }

  private find(handle: BatchHandle): SimBatch {
    const batch = this.batches.find(b => b.handle.provider.batchIds[0] === handle.provider.batchIds[0])
    if (!batch) throw new Error(`unknown simulated batch ${handle.id}`)
    return batch
  }

  complete(index: number, results: BatchResult[]): void {
    const batch = this.batches[index]!
    batch.results = results
    batch.state = "ended"
  }

  completeAll(index: number): void {
    const batch = this.batches[index]!
    batch.results = batch.requests.map(r => succeeded(r.customId))
    batch.state = "ended"
  }

  async status(handle: BatchHandle): Promise<BatchStatus> {
    const batch = this.find(handle)
    const counts: BatchCounts = {
      processing: batch.state === "ended" || batch.state === "failed" ? 0 : batch.requests.length,
      succeeded: batch.results.filter(r => r.outcome === "succeeded").length,
      errored: batch.results.filter(r => r.outcome === "errored").length,
      canceled: batch.results.filter(r => r.outcome === "canceled").length,
      expired: batch.results.filter(r => r.outcome === "expired").length,
    }
    return normalizeBatchStatus({ state: batch.state, counts, providerStatus: batch.state })
  }

  async *results(handle: BatchHandle): AsyncIterable<BatchResult> {
    const batch = this.find(handle)
    if (batch.state !== "ended" && batch.state !== "failed") return
    for (const result of batch.results) yield result
  }

  async cancel(handle: BatchHandle): Promise<void> {
    this.cancelCalls += 1
    if (this.cancelUnsupported) throw new BatchUnsupportedError("cancel", this.id)
    const batch = this.find(handle)
    batch.results = batch.requests.map(r => ({ customId: r.customId, outcome: "canceled" as const }))
    batch.state = "ended"
  }
}

function serviceWith(
  stateDir: string,
  driver: SimulatedDriver,
  opts: {
    now?: () => number
    prof?: AuthProfile
    getProfile?: (ref: string) => Promise<AuthProfile | undefined>
  } = {},
): BatchService {
  const prof = opts.prof ?? profile()
  return new BatchService({
    stateDir,
    getProfile: opts.getProfile ?? (async () => prof),
    createDriver: () => ({ ok: true, driver }),
    ...(opts.now ? { now: opts.now } : {}),
    pollIntervalMs: 60_000,
  })
}

async function submitInput(over: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return {
    requests: [request("a"), request("b")],
    profileRef: "p-api",
    onComplete: { kind: "inbox", sessionId: "sess_caller" },
    maxCostUsd: 1,
    ...over,
  }
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error("timed out waiting for condition")
}

/** Raw lines of a batch's `results.jsonl`, so a test can assert that nothing at
 *  all was appended (a record read would hide a later duplicate). */
async function resultsLines(stateDir: string, batchId: string): Promise<string[]> {
  const raw = await readFile(join(stateDir, "batches", batchId, "results.jsonl"), "utf8").catch(() => "")
  return raw.split("\n").filter(line => line.trim() !== "")
}

describe("BatchService", () => {
  let stateDir: string
  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), "batch-service-"))
  })
  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true })
  })

  it("(a) submits, finishes, and indexes results by customId", async () => {
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(await submitInput())
    expect(res).toMatchObject({ ok: true, requestCount: 2, created: true })
    if (!res.ok) throw new Error(res.message)
    const submitted = await service.status(res.jobId)
    expect(submitted).toMatchObject({ ok: true, job: { state: "in_progress", counts: { processing: 2 } } })

    driver.complete(0, [succeeded("b"), succeeded("a")])
    await service.pollOnce()
    const status = await service.status(res.jobId)
    expect(status).toMatchObject({
      ok: true,
      job: { state: "completed", counts: { succeeded: 2, errored: 0, expired: 0, processing: 0 } },
    })
    const page = await service.results(res.jobId)
    expect(page.ok).toBe(true)
    if (!page.ok) throw new Error(page.message)
    // Results are ordered by the submitted customId order, never provider order.
    expect(page.results.map(r => r.customId)).toEqual(["a", "b"])
    expect(page.results[0]!.message?.content[0]!.text).toBe("answer a")
    const raw = await readFile(page.resultsPath, "utf8")
    expect(raw.trim().split("\n")).toHaveLength(2)
    await service.stop()
  })

  it("(b) a service destroyed and recreated on the same folder finishes an open job", async () => {
    const driver = new SimulatedDriver()
    const first = serviceWith(stateDir, driver)
    const res = await first.submit(await submitInput())
    if (!res.ok) throw new Error(res.message)
    expect(first.polling).toBe(true)
    await first.stop()
    expect(first.polling).toBe(false)

    const second = serviceWith(stateDir, driver)
    await second.start()
    expect(second.polling).toBe(true)
    const before = await second.status(res.jobId)
    expect(before).toMatchObject({ ok: true, job: { state: "in_progress" } })

    driver.completeAll(0)
    await second.pollOnce()
    const after = await second.status(res.jobId)
    expect(after).toMatchObject({ ok: true, job: { state: "completed", counts: { succeeded: 2 } } })
    expect(second.polling).toBe(false)
    const results = await second.results(res.jobId)
    expect(results.ok && results.results.map(r => r.customId)).toEqual(["a", "b"])
    await second.stop()
  })

  it("(c) resubmits expired items once in a child batch and closes complete", async () => {
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(
      await submitInput({ requests: [request("ok"), request("e1"), request("e2")] }),
    )
    if (!res.ok) throw new Error(res.message)
    driver.complete(0, [
      succeeded("ok"),
      { customId: "e1", outcome: "expired" },
      { customId: "e2", outcome: "expired" },
    ])
    await service.pollOnce()
    expect(driver.submitCalls).toBe(2)
    expect(driver.batches[1]!.requests.map(r => r.customId)).toEqual(["e1", "e2"])
    const mid = await service.status(res.jobId)
    expect(mid).toMatchObject({ ok: true, job: { state: "in_progress", resubmitsUsed: 1 } })

    driver.complete(1, [succeeded("e1"), succeeded("e2")])
    await service.pollOnce()
    const done = await service.status(res.jobId)
    expect(done).toMatchObject({
      ok: true,
      job: { state: "completed", resubmitsUsed: 1, counts: { succeeded: 3, expired: 0, processing: 0 } },
    })
    const page = await service.results(res.jobId)
    expect(page.ok && page.results.map(r => [r.customId, r.outcome])).toEqual([
      ["ok", "succeeded"],
      ["e1", "succeeded"],
      ["e2", "succeeded"],
    ])
    await service.stop()
  })

  it("(d) closes failed: deadline with the missing customIds; received results stay readable", async () => {
    let now = Date.parse("2026-12-27T10:00:00.000Z")
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver, { now: () => now })
    const res = await service.submit(
      await submitInput({ requests: [request("done"), request("late")] }),
    )
    if (!res.ok) throw new Error(res.message)
    expect(res.deadlineAt).toBe(new Date(now + 2 * DAY_MS).toISOString())

    // Primary finishes with one success and one expired item; the child batch
    // (the resubmission) is still pending when the 48 h deadline passes.
    driver.complete(0, [succeeded("done"), { customId: "late", outcome: "expired" }])
    await service.pollOnce()
    expect(driver.submitCalls).toBe(2)

    now += 2 * DAY_MS + 1
    await service.pollOnce()
    const status = await service.status(res.jobId)
    expect(status).toMatchObject({
      ok: true,
      job: {
        state: "failed",
        failureReason: "deadline",
        counts: { succeeded: 1, expired: 1, processing: 0 },
      },
    })
    if (!status.ok) throw new Error(status.message)
    expect(status.job.missingCustomIds).toEqual(["late"])
    expect(status.job.state).toBe("failed")
    const page = await service.results(res.jobId)
    expect(page.ok && page.results.find(r => r.customId === "done")?.outcome).toBe("succeeded")
    await service.stop()
  })

  it("(e) the same idempotencyKey returns the existing job and calls the driver once", async () => {
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver)
    const input = await submitInput({ idempotencyKey: "review-42" })
    const first = await service.submit(input)
    const second = await service.submit(input)
    if (!first.ok || !second.ok) throw new Error("submit failed")
    expect(second.jobId).toBe(first.jobId)
    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(driver.submitCalls).toBe(1)
    expect((await service.listJobs()).ok).toBe(true)
    const list = await service.listJobs()
    expect(list.ok && list.jobs).toHaveLength(1)
    await service.stop()
  })

  it("(f) refuses a subscription profile without creating a driver or a job", async () => {
    const driver = new SimulatedDriver()
    const createDriver = vi.fn(() => ({ ok: true as const, driver }))
    const service = new BatchService({
      stateDir,
      getProfile: async () => profile({ method: "oauth-bearer", credentialRef: undefined } as Partial<AuthProfile>),
      createDriver,
    })
    const res = await service.submit(await submitInput())
    expect(res).toMatchObject({ ok: false, error: "unsupported_for_batch" })
    expect(driver.submitCalls).toBe(0)
    expect(createDriver).not.toHaveBeenCalled()
    const list = await service.listJobs()
    expect(list.ok && list.jobs).toEqual([])
    await service.stop()
  })

  it("refuses the local queue by default and accepts it only with allowEmulation", async () => {
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver, {
      prof: profile({ endpoint: "xai" }),
    })
    const refused = await service.submit(await submitInput())
    expect(refused).toMatchObject({ ok: false, error: "unsupported_for_batch" })
    expect(driver.submitCalls).toBe(0)
    const allowed = await service.submit(await submitInput({ allowEmulation: true }))
    expect(allowed.ok).toBe(true)
    expect(driver.submitCalls).toBe(1)
    await service.stop()
  })

  it("reads paginated results and filters by customId; cancels an open job", async () => {
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(
      await submitInput({ requests: [request("a"), request("b"), request("c")] }),
    )
    if (!res.ok) throw new Error(res.message)
    const page1 = await service.results(res.jobId, { limit: 2 })
    if (!page1.ok) throw new Error(page1.message)
    expect(page1.results).toEqual([])
    driver.complete(0, [succeeded("a"), succeeded("b"), succeeded("c")])
    await service.pollOnce()
    const first = await service.results(res.jobId, { limit: 2 })
    if (!first.ok) throw new Error(first.message)
    expect(first.results.map(r => r.customId)).toEqual(["a", "b"])
    expect(first.nextOffset).toBe(2)
    const second = await service.results(res.jobId, { limit: 2, offset: 2 })
    expect(second.ok && second.results.map(r => r.customId)).toEqual(["c"])
    const one = await service.results(res.jobId, { customId: "b" })
    expect(one.ok && one.results.map(r => r.customId)).toEqual(["b"])

    const open = await service.submit(await submitInput({ requests: [request("x"), request("y")] }))
    if (!open.ok) throw new Error(open.message)
    const canceled = await service.cancel(open.jobId)
    expect(canceled).toMatchObject({ ok: true, cancelled: true, state: "canceled" })
    expect(driver.cancelCalls).toBe(1)
    const status = await service.status(open.jobId)
    expect(status).toMatchObject({ ok: true, job: { state: "canceled", counts: { canceled: 2 } } })
    await service.stop()
  })

  it("reports an unsupported cancel without changing the job", async () => {
    const driver = new SimulatedDriver()
    driver.cancelUnsupported = true
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(await submitInput())
    if (!res.ok) throw new Error(res.message)
    const canceled = await service.cancel(res.jobId)
    expect(canceled).toMatchObject({ ok: false, error: "unsupported" })
    const status = await service.status(res.jobId)
    expect(status).toMatchObject({ ok: true, job: { state: "in_progress" } })
    await service.stop()
  })

  it("drains a batch that completed at the deadline instead of closing it failed", async () => {
    let now = Date.parse("2026-12-27T10:00:00.000Z")
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver, { now: () => now })
    const res = await service.submit(await submitInput())
    if (!res.ok) throw new Error(res.message)
    now = Date.parse(res.deadlineAt)
    driver.completeAll(0)
    await service.pollOnce()
    const status = await service.status(res.jobId)
    expect(status).toMatchObject({
      ok: true,
      job: { state: "completed", counts: { succeeded: 2 } },
    })
    if (!status.ok) throw new Error(status.message)
    expect(status.job.failureReason).toBeUndefined()
    expect(status.job.missingCustomIds).toBeUndefined()
    await service.stop()
  })

  it("survives a restart with an OpenRouter-style driver whose results need the handle mapping", async () => {
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input)
      if (init?.method === "POST" && url.endsWith("/batches")) {
        const body = JSON.parse(String(init.body)) as { model: string; requests: unknown[] }
        const id = `or_${submitCalls + 1}`
        submitCalls += 1
        return Response.json({ id, status: "validating", model: body.model })
      }
      if (url.endsWith("/or_1")) return Response.json({ id: "or_1", status: "expired" })
      if (url.endsWith("/or_2")) {
        return Response.json({
          id: "or_2",
          status: "completed",
          results: [
            {
              custom_id: "a",
              response: {
                content: [{ type: "text", text: "ok" }],
                model: "claude-sonnet-5",
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            },
          ],
        })
      }
      throw new Error(`unexpected fetch ${url}`)
    }) as typeof fetch
    let submitCalls = 0
    const prof = profile({ id: "p-or", endpoint: "openrouter" })
    const make = () =>
      new BatchService({
        stateDir,
        getProfile: async () => prof,
        createDriver: () => ({
          ok: true,
          driver: openrouterBatchDriver({
            apiKey: "or-key",
            baseUrl: "https://openrouter.test/api/beta",
            fetch: fetchImpl,
          }),
        }),
        pollIntervalMs: 60_000,
      })
    const first = make()
    const res = await first.submit(await submitInput({ requests: [request("a")] }))
    if (!res.ok) throw new Error(res.message)
    await first.stop()

    const second = make()
    await second.start()
    await second.pollOnce()
    expect(submitCalls).toBe(2)
    const mid = await second.status(res.jobId)
    expect(mid).toMatchObject({ ok: true, job: { state: "in_progress", resubmitsUsed: 1 } })
    await second.pollOnce()
    const done = await second.status(res.jobId)
    expect(done).toMatchObject({
      ok: true,
      job: { state: "completed", counts: { succeeded: 1, expired: 0, processing: 0 } },
    })
    await second.stop()
  })

  it("scopes idempotencyKey to the profile and rejects a reused key with different inputs", async () => {
    const driver = new SimulatedDriver()
    const profiles: Record<string, AuthProfile> = {
      "p-a": profile({ id: "p-a" }),
      "p-b": profile({ id: "p-b" }),
    }
    const service = new BatchService({
      stateDir,
      getProfile: async ref => profiles[ref],
      createDriver: () => ({ ok: true, driver }),
      pollIntervalMs: 60_000,
    })
    const base = await submitInput({ idempotencyKey: "shared-key" })
    const a = await service.submit({ ...base, profileRef: "p-a" })
    const b = await service.submit({ ...base, profileRef: "p-b" })
    if (!a.ok || !b.ok) throw new Error("both profiles should get their own job")
    expect(a.jobId).not.toBe(b.jobId)
    expect(driver.submitCalls).toBe(2)

    const differentRequests = await service.submit({
      ...base,
      profileRef: "p-a",
      requests: [request("other")],
    })
    expect(differentRequests).toMatchObject({ ok: false, error: "invalid_input" })
    const differentSink = await service.submit({
      ...base,
      profileRef: "p-a",
      onComplete: { kind: "inbox", sessionId: "sess_other" },
    })
    expect(differentSink).toMatchObject({ ok: false, error: "invalid_input" })
    expect(driver.submitCalls).toBe(2)
    await service.stop()
  })

  it("reads requestsFile within the allowed roots and enforces size, line and model rules", async () => {
    const driver = new SimulatedDriver()
    const allowed = join(stateDir, "allowed")
    await mkdir(allowed, { recursive: true })
    const inside = join(allowed, "requests.jsonl")
    await writeFile(inside, [request("a"), request("b")].map(r => JSON.stringify(r)).join("\n") + "\n", "utf8")
    const make = (over: Record<string, unknown> = {}) =>
      new BatchService({
        stateDir,
        getProfile: async () => profile(),
        createDriver: () => ({ ok: true, driver }),
        requestsFileRoots: [allowed],
        pollIntervalMs: 60_000,
        ...over,
      })
    const service = make()
    const ok = await service.submit({ requestsFile: inside, profileRef: "p-api", maxCostUsd: 10, onComplete: { kind: "inbox", sessionId: "s" } })
    expect(ok).toMatchObject({ ok: true, requestCount: 2 })

    const outside = await service.submit({
      requestsFile: join(stateDir, "elsewhere.jsonl"),
      profileRef: "p-api",
      maxCostUsd: 10,
      onComplete: { kind: "inbox", sessionId: "s" },
    })
    expect(outside).toMatchObject({ ok: false, error: "invalid_input" })
    const outsideRoot = await service.submit({
      requestsFile: join(stateDir, "not-allowed.jsonl"),
      profileRef: "p-api",
      maxCostUsd: 10,
      onComplete: { kind: "inbox", sessionId: "s" },
    })
    expect(outsideRoot).toMatchObject({ ok: false, error: "invalid_input" })
    await service.stop()

    const smallLines = make({ maxRequestsFileLines: 2 })
    const tooManyLines = await smallLines.submit({
      requestsFile: inside,
      profileRef: "p-api",
      maxCostUsd: 10,
      onComplete: { kind: "inbox", sessionId: "s" },
    })
    expect(tooManyLines).toMatchObject({ ok: false, error: "invalid_input" })
    await smallLines.stop()

    const smallBytes = make({ maxRequestsFileBytes: 50 })
    const tooBig = await smallBytes.submit({
      requestsFile: inside,
      profileRef: "p-api",
      maxCostUsd: 10,
      onComplete: { kind: "inbox", sessionId: "s" },
    })
    expect(tooBig).toMatchObject({ ok: false, error: "invalid_input" })
    await smallBytes.stop()

    const restrictedProfile = new BatchService({
      stateDir,
      getProfile: async () => profile({ models: { mode: "allow", ids: ["vendor/other"] } } as Partial<AuthProfile>),
      createDriver: () => ({ ok: true, driver }),
      pollIntervalMs: 60_000,
    })
    const denied = await restrictedProfile.submit(await submitInput({ requests: [request("a")] }))
    expect(denied).toMatchObject({ ok: false, error: "model_not_allowed" })
    await restrictedProfile.stop()

    const sinkService = make()
    const unsupportedSink = await sinkService.submit({
      requests: [request("a")],
      profileRef: "p-api",
      maxCostUsd: 10,
      onComplete: { kind: "workflow", runId: "r1", stepId: "s1" },
    })
    expect(unsupportedSink).toMatchObject({ ok: false, error: "invalid_input" })
    await sinkService.stop()
  })

  it("resolves slot refs and maps slot failures to explicit errors", async () => {
    const driver = new SimulatedDriver()
    const okService = new BatchService({
      stateDir,
      getProfile: async () => profile(),
      resolveRef: async () => ({ profileRef: "p-api", slot: "fast" }),
      createDriver: () => ({ ok: true, driver }),
      pollIntervalMs: 60_000,
    })
    const ok = await okService.submit(await submitInput({ profileRef: "slot:fast" }))
    expect(ok.ok).toBe(true)
    await okService.stop()

    const failing = new BatchService({
      stateDir,
      getProfile: async () => profile(),
      resolveRef: async () => {
        throw new Error("no such slot")
      },
      createDriver: () => ({ ok: true, driver }),
      pollIntervalMs: 60_000,
    })
    const refused = await failing.submit(await submitInput({ profileRef: "slot:fast" }))
    expect(refused).toMatchObject({ ok: false, error: "profile_not_found" })
    await failing.stop()
  })

  it("returns explicit errors for validation and persistence failures and never throws", async () => {
    const driver = new SimulatedDriver()
    const throwingProfile = new BatchService({
      stateDir,
      getProfile: async () => {
        throw new Error("profile store unreadable")
      },
      createDriver: () => ({ ok: true, driver }),
    })
    await expect(throwingProfile.submit(await submitInput())).resolves.toMatchObject({
      ok: false,
      error: "upstream_error",
    })
    await throwingProfile.stop()

    driver.submitError = new BatchValidationError("mixed models not supported")
    const validation = serviceWith(stateDir, driver)
    expect(await validation.submit(await submitInput())).toMatchObject({ ok: false, error: "invalid_input" })
    await validation.stop()
    driver.submitError = undefined

    const cancelSpy = vi.fn(async () => undefined)
    const persistenceDriver: BatchDriver = {
      ...driver,
      id: "sim-persist",
      submit: async requests => {
        driver.submitCalls += 1
        return {
          version: 1,
          id: newBatchId(),
          driver: "sim-persist",
          provider: { batchIds: ["persist-1"] },
          createdAt: new Date().toISOString(),
          requestCount: requests.length,
          models: Array.from(new Set(requests.map(r => r.body.model))),
        }
      },
      cancel: cancelSpy,
      status: async () => normalizeBatchStatus({ state: "in_progress", counts: { processing: 1, succeeded: 0, errored: 0, canceled: 0, expired: 0 } }),
      results: async function* () {},
    }
    const persistentFail = new BatchService({
      stateDir,
      getProfile: async () => profile(),
      createDriver: () => ({ ok: true, driver: persistenceDriver }),
    })
    vi.spyOn(persistentFail.registry.store, "create").mockRejectedValue(new Error("disk full"))
    const failed = await persistentFail.submit(await submitInput())
    expect(failed).toMatchObject({ ok: false, error: "upstream_error" })
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    const listed = await persistentFail.listJobs()
    expect(listed.ok && listed.jobs).toEqual([])
    await persistentFail.stop()
  })

  it("refuses emulation without a credential and rejects content the emulation cannot carry", async () => {
    const noCredential = new BatchService({
      stateDir,
      getProfile: async () => profile({ endpoint: "xai" }),
      resolveCredential: async () => undefined,
      pollIntervalMs: 60_000,
    })
    const missing = await noCredential.submit(await submitInput({ allowEmulation: true }))
    expect(missing).toMatchObject({ ok: false, error: "credential_missing" })
    await noCredential.stop()

    const fetchSpy = vi.fn(async () => {
      throw new Error("network must not be called")
    })
    const emulation = new BatchService({
      stateDir,
      getProfile: async () => profile({ endpoint: "xai" }),
      resolveCredential: async () => "sk-test",
      fetch: fetchSpy as unknown as typeof fetch,
      pollIntervalMs: 60_000,
    })
    const withTools = await emulation.submit(
      await submitInput({
        allowEmulation: true,
        requests: [
          {
            customId: "t",
            body: {
              model: "claude-sonnet-5",
              max_tokens: 16,
              tools: [{ name: "search" }],
              messages: [{ role: "user", content: "x" }],
            },
          },
        ],
      }),
    )
    expect(withTools).toMatchObject({ ok: false, error: "invalid_input" })
    const withImage = await emulation.submit(
      await submitInput({
        allowEmulation: true,
        requests: [
          {
            customId: "t",
            body: {
              model: "claude-sonnet-5",
              max_tokens: 16,
              messages: [
                {
                  role: "user",
                  content: [{ type: "image", source: { type: "base64", data: "abc" } }],
                },
              ],
            },
          },
        ],
      }),
    )
    expect(withImage).toMatchObject({ ok: false, error: "invalid_input" })
    expect(fetchSpy).not.toHaveBeenCalled()
    await emulation.stop()
  })

  it("stops an emulated job's workers on stop and resumes the batch after a restart", async () => {
    const prof = profile({ id: "p-emu", endpoint: "xai" })
    let started = 0
    let releaseComplete!: () => void
    const completeGate = new Promise<void>(resolve => (releaseComplete = resolve))
    const first = new BatchService({
      stateDir,
      getProfile: async () => prof,
      resolveCredential: async () => "sk-test",
      emulationComplete: async body => {
        started += 1
        await completeGate
        return {
          content: [{ type: "text", text: `ok ${body.messages[0]?.content}` }],
          model: body.model,
          usage: { input_tokens: 3, output_tokens: 1 },
        }
      },
      pollIntervalMs: 60_000,
    })
    const submitted = await first.submit(await submitInput({ allowEmulation: true }))
    if (!submitted.ok) throw new Error(submitted.message)
    await waitFor(() => started === 2)
    // stop() must not resolve while an emulation worker is in flight, and the
    // item it returns afterwards must not be written: the batch stays resumable.
    let stopped = false
    const stopping = first.stop().then(() => {
      stopped = true
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(stopped).toBe(false)
    releaseComplete()
    await stopping
    expect(stopped).toBe(true)
    expect(await resultsLines(stateDir, submitted.jobId)).toEqual([])
    const afterStop = await first.status(submitted.jobId)
    expect(afterStop).toMatchObject({
      ok: true,
      job: { state: "in_progress", counts: { processing: 2 } },
    })

    const second = new BatchService({
      stateDir,
      getProfile: async () => prof,
      resolveCredential: async () => "sk-test",
      emulationComplete: async body => ({
        content: [{ type: "text", text: `ok ${body.messages[0]?.content}` }],
        model: body.model,
        usage: { input_tokens: 3, output_tokens: 1 },
      }),
      pollIntervalMs: 60_000,
    })
    await second.start()
    let status = await second.status(submitted.jobId)
    for (let i = 0; i < 60; i++) {
      await second.pollOnce()
      status = await second.status(submitted.jobId)
      if (status.ok && status.job.state === "completed") break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(status).toMatchObject({
      ok: true,
      job: { state: "completed", counts: { succeeded: 2, processing: 0 } },
    })
    await second.stop()
  })

  it("serializes concurrent idempotent submits so the provider is called once", async () => {
    const driver = new SimulatedDriver()
    let releaseSubmit!: () => void
    const submitGate = new Promise<void>(resolve => (releaseSubmit = resolve))
    let submitStarted!: () => void
    const started = new Promise<void>(resolve => (submitStarted = resolve))
    const originalSubmit = driver.submit.bind(driver)
    driver.submit = async requests => {
      submitStarted()
      await submitGate
      return originalSubmit(requests)
    }
    const service = serviceWith(stateDir, driver)
    const input = await submitInput({ idempotencyKey: "concurrent-key" })
    const first = service.submit(input)
    const second = service.submit(input)
    await started
    releaseSubmit()
    const [a, b] = await Promise.all([first, second])
    if (!a.ok || !b.ok) throw new Error("both calls should succeed")
    expect(a.jobId).toBe(b.jobId)
    expect([a.created, b.created].sort()).toEqual([false, true])
    expect(driver.submitCalls).toBe(1)
    const list = await service.listJobs()
    expect(list.ok && list.jobs).toHaveLength(1)
    await service.stop()
  })

  it("starts no work on a tick after stop, and start() re-arms the poller", async () => {
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(await submitInput())
    if (!res.ok) throw new Error(res.message)
    await service.stop()
    expect(service.polling).toBe(false)
    // A stopped service starts nothing, not even a submitted batch.
    expect(await service.submit(await submitInput())).toMatchObject({ ok: false, error: "upstream_error" })
    const statusSpy = vi.spyOn(driver, "status")
    driver.completeAll(0)
    await service.pollOnce()
    expect(statusSpy).not.toHaveBeenCalled()
    expect(await service.status(res.jobId)).toMatchObject({ ok: true, job: { state: "in_progress" } })

    await service.start()
    expect(service.polling).toBe(true)
    await service.pollOnce()
    expect(await service.status(res.jobId)).toMatchObject({
      ok: true,
      job: { state: "completed", counts: { succeeded: 2 } },
    })
    await service.stop()
  })

  it("closes an emulated job at the deadline and stops its workers before saving it", async () => {
    let now = Date.parse("2026-12-27T10:00:00.000Z")
    let started = 0
    let releaseComplete!: () => void
    const completeGate = new Promise<void>(resolve => (releaseComplete = resolve))
    const service = new BatchService({
      stateDir,
      getProfile: async () => profile({ id: "p-emu", endpoint: "xai" }),
      resolveCredential: async () => "sk-test",
      emulationComplete: async body => {
        started += 1
        await completeGate
        return {
          content: [{ type: "text", text: `ok ${body.messages[0]?.content}` }],
          model: body.model,
          usage: { input_tokens: 3, output_tokens: 1 },
        }
      },
      now: () => now,
      pollIntervalMs: 60_000,
    })
    const res = await service.submit(await submitInput({ allowEmulation: true }))
    if (!res.ok) throw new Error(res.message)
    await waitFor(() => started === 2)
    now = Date.parse(res.deadlineAt)
    let ticked = false
    const tick = service.pollOnce().then(() => {
      ticked = true
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    // closeJob waits for the in-flight items instead of saving a terminal record
    // its workers can still write behind.
    expect(ticked).toBe(false)
    releaseComplete()
    await tick
    expect(ticked).toBe(true)
    const status = await service.status(res.jobId)
    expect(status).toMatchObject({
      ok: true,
      job: { state: "failed", failureReason: "deadline", missingCustomIds: ["a", "b"] },
    })
    expect(await resultsLines(stateDir, res.jobId)).toEqual([])
    await service.stop()
  })

  it("arms the poller from the saved job even when a registry read fails", async () => {
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver)
    const cancelSpy = vi.spyOn(driver, "cancel")
    const openSpy = vi.spyOn(service.registry, "open").mockRejectedValueOnce(new Error("transient read error"))
    const res = await service.submit(await submitInput())
    expect(res).toMatchObject({ ok: true, created: true })
    if (!res.ok) throw new Error(res.message)
    // A poller read failing is not a persistence failure: the batch is not
    // cancelled, and the poller is armed from the job we just saved rather than
    // from a read that can fail and leave nothing to wake it.
    expect(cancelSpy).not.toHaveBeenCalled()
    expect(service.polling).toBe(true)
    const listed = await service.listJobs()
    expect(listed.ok && listed.jobs).toHaveLength(1)
    openSpy.mockRestore()
    driver.completeAll(0)
    await service.pollOnce()
    expect(await service.status(res.jobId)).toMatchObject({
      ok: true,
      job: { state: "completed", counts: { succeeded: 2 } },
    })
    await service.stop()
  })

  it("drains a submit in flight before stop resolves and leaves no job behind", async () => {
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver)
    const originalSubmit = driver.submit.bind(driver)
    let releaseSubmit!: () => void
    const submitGate = new Promise<void>(resolve => (releaseSubmit = resolve))
    let submitStarted!: () => void
    const started = new Promise<void>(resolve => (submitStarted = resolve))
    driver.submit = async requests => {
      submitStarted()
      await submitGate
      return originalSubmit(requests)
    }
    const cancelSpy = vi.spyOn(driver, "cancel")
    const input = await submitInput()
    const pending = service.submit(input)
    await started
    let stopped = false
    const stopping = service.stop().then(() => {
      stopped = true
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    // stop() waits for the submit it admitted, it does not let it run on alone.
    expect(stopped).toBe(false)
    releaseSubmit()
    const submitted = await pending
    await stopping
    expect(submitted).toMatchObject({ ok: false, error: "upstream_error" })
    // The provider accepted it, so it is cancelled and nothing is persisted.
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    const listed = await service.listJobs()
    expect(listed.ok && listed.jobs).toEqual([])
    // And a submit arriving after stop() starts nothing at all.
    expect(await service.submit(input)).toMatchObject({ ok: false, error: "upstream_error" })
    expect(driver.submitCalls).toBe(1)
  })

  it("drains a cancel in flight before stop resolves", async () => {
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(await submitInput())
    if (!res.ok) throw new Error(res.message)
    const originalCancel = driver.cancel.bind(driver)
    let releaseCancel!: () => void
    const cancelGate = new Promise<void>(resolve => (releaseCancel = resolve))
    let cancelStarted!: () => void
    const started = new Promise<void>(resolve => (cancelStarted = resolve))
    driver.cancel = async handle => {
      cancelStarted()
      await cancelGate
      return originalCancel(handle)
    }
    const canceling = service.cancel(res.jobId)
    await started
    let stopped = false
    const stopping = service.stop().then(() => {
      stopped = true
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(stopped).toBe(false)
    releaseCancel()
    expect(await canceling).toMatchObject({ ok: true, cancelled: true, state: "canceled" })
    await stopping
    expect(stopped).toBe(true)
    expect(await service.status(res.jobId)).toMatchObject({ ok: true, job: { state: "canceled" } })
    // A cancel requested after stop() no longer touches the job.
    expect(await service.cancel(res.jobId)).toMatchObject({ ok: false, error: "upstream_error" })
  })

  it("keeps the poller armed after a stale empty open-jobs read", async () => {
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver)
    const originalOpen = service.registry.open.bind(service.registry)
    let releaseOpen!: () => void
    const openGate = new Promise<void>(resolve => (releaseOpen = resolve))
    let readTaken!: () => void
    const readSnapshot = new Promise<void>(resolve => (readTaken = resolve))
    // Take a real (empty) snapshot, then hold it: this is the read a start() or
    // a tick began before the job existed.
    const openSpy = vi.spyOn(service.registry, "open").mockImplementation(async () => {
      const snapshot = await originalOpen()
      readTaken()
      await openGate
      return snapshot
    })
    const starting = service.start()
    await readSnapshot
    const res = await service.submit(await submitInput())
    expect(res).toMatchObject({ ok: true })
    if (!res.ok) throw new Error(res.message)
    expect(service.polling).toBe(true)
    releaseOpen()
    await starting
    openSpy.mockRestore()
    // The stale empty snapshot must not disarm the poller for the saved job.
    expect(service.polling).toBe(true)
    driver.completeAll(0)
    await service.pollOnce()
    expect(await service.status(res.jobId)).toMatchObject({
      ok: true,
      job: { state: "completed", counts: { succeeded: 2 } },
    })
    await service.stop()
  })

  it("ignores an updatePoller left pending by stop", async () => {
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(await submitInput())
    if (!res.ok) throw new Error(res.message)
    const originalOpen = service.registry.open.bind(service.registry)
    let releaseOpen!: () => void
    const openGate = new Promise<void>(resolve => (releaseOpen = resolve))
    let openStarted!: () => void
    const started = new Promise<void>(resolve => (openStarted = resolve))
    const openSpy = vi.spyOn(service.registry, "open").mockImplementation(async () => {
      openStarted()
      await openGate
      return originalOpen()
    })
    // start() reads the open jobs to arm the poller; that read is left pending
    // across the stop().
    const starting = service.start()
    await started
    await service.stop()
    releaseOpen()
    await starting
    openSpy.mockRestore()
    expect(service.polling).toBe(false)
  })

  it("serializes cancel with an in-flight poll tick and keeps the canceled state terminal", async () => {
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(await submitInput())
    if (!res.ok) throw new Error(res.message)
    const originalStatus = driver.status.bind(driver)
    let releaseStatus!: () => void
    const statusGate = new Promise<void>(resolve => (releaseStatus = resolve))
    let statusStarted!: () => void
    const started = new Promise<void>(resolve => (statusStarted = resolve))
    driver.status = async handle => {
      statusStarted()
      await statusGate
      return originalStatus(handle)
    }
    const tick = service.pollOnce()
    await started
    const cancelPromise = service.cancel(res.jobId)
    releaseStatus()
    await tick
    const canceled = await cancelPromise
    expect(canceled).toMatchObject({ ok: true, cancelled: true, state: "canceled" })
    const status = await service.status(res.jobId)
    expect(status).toMatchObject({ ok: true, job: { state: "canceled" } })
    await service.pollOnce()
    const after = await service.status(res.jobId)
    expect(after).toMatchObject({ ok: true, job: { state: "canceled" } })
    await service.stop()
  })

  it("does not apply the deadline when a poll tick hits a transient status error", async () => {
    let now = Date.parse("2026-12-27T10:00:00.000Z")
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver, { now: () => now })
    const res = await service.submit(await submitInput())
    if (!res.ok) throw new Error(res.message)
    now = Date.parse(res.deadlineAt)
    driver.completeAll(0)
    const originalStatus = driver.status.bind(driver)
    let failures = 1
    driver.status = async handle => {
      if (failures > 0) {
        failures -= 1
        throw new Error("transient network error")
      }
      return originalStatus(handle)
    }
    await service.pollOnce()
    const mid = await service.status(res.jobId)
    expect(mid).toMatchObject({ ok: true, job: { state: "in_progress" } })
    await service.pollOnce()
    const done = await service.status(res.jobId)
    expect(done).toMatchObject({
      ok: true,
      job: { state: "completed", counts: { succeeded: 2 } },
    })
    await service.stop()
  })

  it("compensates a failed child-batch persistence and retries the resubmission", async () => {
    const driver = new SimulatedDriver()
    const service = serviceWith(stateDir, driver)
    const res = await service.submit(await submitInput({ requests: [request("done"), request("late")] }))
    if (!res.ok) throw new Error(res.message)
    const cancelSpy = vi.spyOn(driver, "cancel")
    driver.complete(0, [succeeded("done"), { customId: "late", outcome: "expired" }])
    const createSpy = vi.spyOn(service.registry.store, "create").mockRejectedValueOnce(new Error("disk full"))
    await service.pollOnce()
    expect(driver.submitCalls).toBe(2)
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    const mid = await service.status(res.jobId)
    expect(mid).toMatchObject({ ok: true, job: { state: "in_progress", resubmitsUsed: 0 } })
    createSpy.mockRestore()
    await service.pollOnce()
    expect(driver.submitCalls).toBe(3)
    const after = await service.status(res.jobId)
    expect(after).toMatchObject({ ok: true, job: { state: "in_progress", resubmitsUsed: 1 } })
    driver.complete(2, [succeeded("late")])
    await service.pollOnce()
    const done = await service.status(res.jobId)
    expect(done).toMatchObject({
      ok: true,
      job: { state: "completed", counts: { succeeded: 2, expired: 0 } },
    })
    await service.stop()
  })
})
