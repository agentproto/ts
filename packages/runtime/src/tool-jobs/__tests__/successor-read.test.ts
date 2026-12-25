/**
 * A job that settled and was reported before a restart stays under the old id: the successor, whose
 * resumed transcript may carry a cut report pointing at `tool_job_get`, can read it (design 5, "Superseded
 * caller"). Read only, only along a real `continuedTo` chain.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { isSuccessorOf } from "../install.js"
import { createToolJobRegistry, type ToolJobRegistryImpl } from "../registry.js"
import { registerToolJobTools } from "../tools.js"

type Row = { parentSessionId?: string; continuedTo?: string }
const parse = (r: unknown): Record<string, unknown> =>
  JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>

let dir: string
let current: ToolJobRegistryImpl | undefined
// The registry writes its records in the background: wait for them to land, or one
// can create a file in the directory while it is being removed (ENOTEMPTY).
afterEach(async () => {
  await current?.idle()
  current = undefined
  rmSync(dir, { recursive: true, force: true })
})

async function setup(rows: Record<string, Row>) {
  dir = mkdtempSync(join(tmpdir(), "successor-read-"))
  const registry = createToolJobRegistry({ dir })
  current = registry
  const sessions = { get: (id: string) => rows[id] }
  const { job, promise } = registry.start({ callerSessionId: "old", tool: "x", targetId: "agentproto/x", run: async () => "full result" })
  await registry.markDetached(job.id)
  await promise
  await registry.read(job.id)
  const as = async (caller: string) => {
    const server = new McpServer({ name: "t", version: "0" })
    registerToolJobTools(server, { registry, callerSessionId: caller, isSuccessor: (id, p) => isSuccessorOf(sessions, id, p) })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(b)
    const client = new Client({ name: "c", version: "0" })
    await client.connect(a)
    return {
      get: async () => parse(await client.callTool({ name: "tool_job_get", arguments: { jobId: job.id } })),
      cancel: async () => parse(await client.callTool({ name: "tool_job_cancel", arguments: { jobId: job.id } })),
      list: async () => parse(await client.callTool({ name: "tool_job_list", arguments: {} })),
    }
  }
  return { job, as }
}

describe("tool_job_get by a successor of the job's caller", () => {
  const chain: Record<string, Row> = {
    old: { continuedTo: "next" },
    next: { continuedTo: "last" },
    last: {},
    sibling: { parentSessionId: "p" },
    other: {},
  }

  it("the direct successor and the successor of the successor read a settled job", async () => {
    const t = await setup(chain)
    expect(await (await t.as("old")).get()).toMatchObject({ id: t.job.id, status: "done", result: "full result" })
    expect(await (await t.as("next")).get()).toMatchObject({ id: t.job.id, status: "done", result: "full result" })
    expect(await (await t.as("last")).get()).toMatchObject({ id: t.job.id, status: "done" })
  })

  it("an unrelated session and the old row's sibling get not_found", async () => {
    const t = await setup(chain)
    expect(await (await t.as("other")).get()).toMatchObject({ error: "not_found" })
    expect(await (await t.as("sibling")).get()).toMatchObject({ error: "not_found" })
  })

  it("is read only: the successor cannot cancel, and its list does not show the predecessor's jobs", async () => {
    const t = await setup(chain)
    const next = await t.as("next")
    expect(await next.cancel()).toMatchObject({ error: "not_found" })
    expect(((await next.list()).jobs as unknown[]).length).toBe(0)
  })

  it("a caller row gone from the registry ends the chain: not_found", async () => {
    const t = await setup({ next: {}, last: {} })
    expect(await (await t.as("next")).get()).toMatchObject({ error: "not_found" })
  })

  it("a chain that does not reach the requester, and a cycle, answer not_found and terminate", async () => {
    const t = await setup({ old: { continuedTo: "a" }, a: { continuedTo: "b" }, b: { continuedTo: "a" } })
    expect(await (await t.as("zzz")).get()).toMatchObject({ error: "not_found" })
    expect(await (await t.as("a")).get()).toMatchObject({ id: t.job.id })
  })
})
