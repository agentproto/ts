import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import {
  BatchUnsupportedError,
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
import { floorReason } from "../../tool-jobs/detach-config.js"
import { TOOL_FAMILY_DOCS } from "../../tool-docs/index.js"
import { profilesExposingTool } from "../../tools/tool-profiles.js"
import { NATIVE_TOOL_DECLARATIONS } from "../../tools/native-exposure/declarations.js"
import { BatchService } from "../service.js"
import { registerBatchTools, MAX_INLINE_BATCH_REQUESTS } from "../tools.js"

const DAY_MS = 24 * 60 * 60 * 1000
const TOOLS = ["batch_submit", "batch_status", "batch_results", "batch_cancel", "batch_list"] as const

function profile(): AuthProfile {
  return {
    id: "p-api",
    endpoint: "anthropic",
    method: "api-key",
    credentialRef: "cred-ref",
  } as AuthProfile
}

function request(customId: string): BatchRequest {
  return {
    customId,
    body: {
      model: "claude-sonnet-5",
      max_tokens: 64,
      messages: [{ role: "user", content: `question ${customId}` }],
    },
  }
}

function succeeded(customId: string): BatchResult {
  return {
    customId,
    outcome: "succeeded",
    message: {
      content: [{ type: "text", text: `answer ${customId}` }],
      model: "claude-sonnet-5",
      usage: { input_tokens: 10, output_tokens: 5 },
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
  cancelUnsupported = false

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
    if (this.cancelUnsupported) throw new BatchUnsupportedError("cancel", this.id)
    const batch = this.find(handle)
    batch.results = batch.requests.map(r => ({ customId: r.customId, outcome: "canceled" as const }))
    batch.state = "ended"
  }
}

function parse(result: unknown): any {
  const content = (result as { content: Array<{ text: string }> }).content
  return JSON.parse(content[0]!.text)
}

describe("batch tools", () => {
  let stateDir: string
  let driver: SimDriver
  let service: BatchService
  let client: Client
  let close: () => Promise<void>

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), "batch-tools-"))
    driver = new SimDriver()
    service = new BatchService({
      stateDir,
      getProfile: async () => profile(),
      createDriver: () => ({ ok: true, driver }),
      pollIntervalMs: 60_000,
    })
    const server = new McpServer({ name: "batch-tools-test", version: "0" })
    registerBatchTools(server, { service, callerSessionId: "sess_me" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(b)
    client = new Client({ name: "c", version: "0" })
    await client.connect(a)
    close = async () => {
      await client.close().catch(() => undefined)
      await service.stop()
    }
  })

  afterEach(async () => {
    await close()
    await rm(stateDir, { recursive: true, force: true })
  })

  it("is present in the tool list with schemas, docs, declarations and the synchronous floor", async () => {
    const listed = await client.listTools()
    const names = listed.tools.map(tool => tool.name)
    for (const name of TOOLS) {
      expect(names, name).toContain(name)
      const tool = listed.tools.find(t => t.name === name)!
      expect(tool.description, name).toBeTruthy()
      expect(tool.inputSchema, name).toMatchObject({ type: "object" })
    }
    const doc = TOOL_FAMILY_DOCS.find(entry => entry.family === "batch")
    expect(doc).toBeDefined()
    expect(Object.keys(doc!.tools).sort()).toEqual([...TOOLS].sort())
    for (const name of TOOLS) {
      expect(profilesExposingTool(name), name).toContain("full")
      const declaration = NATIVE_TOOL_DECLARATIONS.find(d => d.name === name)
      expect(declaration, name).toBeDefined()
    }
    expect(floorReason({ targetId: "agentproto/batch_submit", tool: "batch_submit", callerSessionId: "sess_me" })).toBe("job-submit")
  })

  it("submits from a JSONL file, reads status and paginated results, cancels an open job", async () => {
    const file = join(stateDir, "requests.jsonl")
    await writeFile(file, [request("a"), request("b"), request("c")].map(r => JSON.stringify(r)).join("\n") + "\n", "utf8")
    const submitted = parse(await client.callTool({
      name: "batch_submit",
      arguments: { requestsFile: file, profileRef: "p-api", maxCostUsd: 10 },
    }))
    expect(submitted).toMatchObject({ requestCount: 3 })
    expect(typeof submitted.jobId).toBe("string")
    expect(typeof submitted.estimatedCostUsd).toBe("number")
    expect(submitted.deadlineAt).toBeTypeOf("string")
    expect(submitted.hint).toContain("Do not poll")
    expect(submitted.hint).toContain("Finish your turn")
    const stored = await service.status(submitted.jobId)
    expect(stored).toMatchObject({ ok: true, job: { onComplete: { kind: "inbox", sessionId: "sess_me" } } })

    const initial = parse(await client.callTool({ name: "batch_status", arguments: { jobId: submitted.jobId } }))
    expect(initial).toMatchObject({ state: "in_progress", counts: { processing: 3 } })

    driver.complete(0, [succeeded("a"), succeeded("b"), succeeded("c")])
    await service.pollOnce()
    const done = parse(await client.callTool({ name: "batch_status", arguments: { jobId: submitted.jobId } }))
    expect(done).toMatchObject({ state: "completed", counts: { succeeded: 3 } })

    const page1 = parse(await client.callTool({
      name: "batch_results",
      arguments: { jobId: submitted.jobId, limit: 2 },
    }))
    expect(page1.results.map((r: BatchResult) => r.customId)).toEqual(["a", "b"])
    expect(page1.resultsPath).toContain("results.jsonl")
    expect(page1.nextOffset).toBe(2)
    const page2 = parse(await client.callTool({
      name: "batch_results",
      arguments: { jobId: submitted.jobId, limit: 2, offset: 2 },
    }))
    expect(page2.results.map((r: BatchResult) => r.customId)).toEqual(["c"])
    const one = parse(await client.callTool({
      name: "batch_results",
      arguments: { jobId: submitted.jobId, customId: "b" },
    }))
    expect(one.results.map((r: BatchResult) => r.customId)).toEqual(["b"])

    const listed = parse(await client.callTool({ name: "batch_list", arguments: { state: "completed" } }))
    expect(listed.jobs.map((job: { jobId: string }) => job.jobId)).toContain(submitted.jobId)

    const open = parse(await client.callTool({
      name: "batch_submit",
      arguments: { requests: [request("x"), request("y")], profileRef: "p-api", maxCostUsd: 10 },
    }))
    const canceled = parse(await client.callTool({ name: "batch_cancel", arguments: { jobId: open.jobId } }))
    expect(canceled).toMatchObject({ ok: true, cancelled: true, state: "canceled" })
    const afterCancel = parse(await client.callTool({ name: "batch_status", arguments: { jobId: open.jobId } }))
    expect(afterCancel).toMatchObject({ state: "canceled", counts: { canceled: 2 } })

    driver.cancelUnsupported = true
    const open2 = parse(await client.callTool({
      name: "batch_submit",
      arguments: { requests: [request("z")], profileRef: "p-api", maxCostUsd: 10 },
    }))
    const unsupported = parse(await client.callTool({ name: "batch_cancel", arguments: { jobId: open2.jobId } }))
    expect(unsupported).toMatchObject({ error: "unsupported" })
    const stillOpen = parse(await client.callTool({ name: "batch_status", arguments: { jobId: open2.jobId } }))
    expect(stillOpen).toMatchObject({ state: "in_progress" })
  })

  it("refuses inline submissions past the inline cap and past the cost ceiling", async () => {
    const tooMany = await client.callTool({
      name: "batch_submit",
      arguments: {
        requests: Array.from({ length: MAX_INLINE_BATCH_REQUESTS + 1 }, (_, i) => request(`r${i}`)),
        profileRef: "p-api",
        maxCostUsd: 10_000,
      },
    })
    expect(parse(tooMany)).toMatchObject({ error: "invalid_input" })
    expect((tooMany as { isError?: boolean }).isError).toBe(true)
    expect(driver.submitCalls).toBe(0)

    const tooExpensive = await client.callTool({
      name: "batch_submit",
      arguments: { requests: [request("a")], profileRef: "p-api", maxCostUsd: 0.000001 },
    })
    expect(parse(tooExpensive)).toMatchObject({ error: "cost_ceiling", maxCostUsd: 0.000001 })
    expect((tooExpensive as { isError?: boolean }).isError).toBe(true)
    expect(driver.submitCalls).toBe(0)
    const list = parse(await client.callTool({ name: "batch_list", arguments: {} }))
    expect(list.jobs).toEqual([])
  })
})
