/**
 * `memory_recall`, `stats: true`, the `retired` journal line, and who may
 * write an item with an owner `recall` (AIP-72 sections 9 and 11). A real
 * `FilesMemoryStore` over a temp dir and the MCP in-memory transport.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"
import { FilesMemoryStore, readRecallEvents, type MemoryDocument } from "@agentproto/memory"

import { HOST_CALLER } from "../../permissions/caller-scope.js"
import { inProcessTools } from "../../tools/guarded-call/in-process-tools.js"
import { registerMemoryTools, resolveMemoryCaller, type MemoryCaller } from "../tools.js"

const OPERATOR: MemoryCaller = { kind: "operator" }
const SUPERVISOR: MemoryCaller = { kind: "session", id: "sess_sup", role: "supervisor" }
const EXECUTOR: MemoryCaller = { kind: "session", id: "sess_exec", role: "executor", anchors: ["project:acme"] }

let root: string
let store: FilesMemoryStore

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "memory-recall-"))
  store = new FilesMemoryStore({ root })
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function doc(slug: string, overrides: Partial<MemoryDocument> = {}): MemoryDocument {
  return {
    schema: "memory/v1",
    slug,
    kind: "feedback",
    type: "feedback",
    title: `Title ${slug}`,
    updated_at: "2026-10-01T00:00:00.000Z",
    tags: ["global"],
    evidence: { trust: "owner" },
    recall: { moments: ["owner-turn"] },
    body: `Body of ${slug}.\n`,
    ...overrides,
  }
}

const commit = (slug: string, overrides: Partial<MemoryDocument> = {}) =>
  store.write(doc(slug, overrides), { mode: "commit" })

async function build(caller: MemoryCaller) {
  const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
  registerMemoryTools(server, { store: () => store, caller, callerScope: HOST_CALLER })
  return server
}

async function harness(caller: MemoryCaller) {
  const server = await build(caller)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test", version: "0.0.1" })
  await client.connect(clientTransport)
  return async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> }
    return JSON.parse(result.content[0]!.text) as Record<string, any>
  }
}

const recall = { moment: "owner-turn", text: "hello" }

describe("memory_recall", () => {
  it("returns the block of the caller's scope and journals what it handed over, each time", async () => {
    const mine = (await commit("mine", { tags: ["project:acme"] })).item.id!
    const elsewhere = (await commit("elsewhere", { tags: ["project:other"] })).item.id!
    const call = await harness(EXECUTOR)
    const first = await call("memory_recall", recall)
    expect(first.items).toEqual([mine])
    expect(first.block).toContain("slug: mine")
    expect(first.block).not.toContain("elsewhere")
    expect(first.omitted).toBe(0)
    await call("memory_recall", recall)
    const events = await readRecallEvents(root)
    expect(events.map((e) => [e.item, e.event, e.moment, e.session])).toEqual([
      [mine, "served", "owner-turn", "sess_exec"],
      [mine, "served", "owner-turn", "sess_exec"],
    ])
    expect(events.map((e) => e.item)).not.toContain(elsewhere)
    expect(JSON.stringify(events)).not.toContain("hello")
  })

  it("reports an item whose recall is not in effect", async () => {
    await mkdir(join(root, "items", "feedback"), { recursive: true })
    await writeFile(
      join(root, "items", "feedback", "mem_hand.md"),
      `---\nid: "mem_hand"\nname: "hand"\ntype: "feedback"\nrecall: "soon"\nevidence: { trust: "owner" }\n---\n`,
    )
    const call = await harness(OPERATOR)
    const result = await call("memory_recall", recall)
    expect(result).toMatchObject({ block: null, skipped: [{ id: "mem_hand", reason: "invalid_recall" }] })
  })

  it("gives a session with memory disabled nothing", async () => {
    await commit("mine")
    const call = await harness({ ...EXECUTOR, memoryDisabled: true })
    expect(await call("memory_recall", recall)).toMatchObject({ block: null, items: [] })
    expect(await readRecallEvents(root)).toEqual([])
  })

  it("still returns the block when the journal cannot be written", async () => {
    await commit("mine")
    await writeFile(join(root, "recall"), "a file where the directory should be")
    const call = await harness(OPERATOR)
    expect((await call("memory_recall", recall)).block).toContain("slug: mine")
  })

  it("scopes by the anchors and agent the daemon recorded on the session", () => {
    const meta = { agentSlug: "scout", memoryRecallAnchors: "agent:scout,project:acme" }
    expect(resolveMemoryCaller("s", () => meta)).toEqual({
      kind: "session",
      id: "s",
      agent: "scout",
      anchors: ["agent:scout", "project:acme"],
    })
  })
})

describe("recall counts and retirement", () => {
  it("adds counts to memory_list and memory_read with stats: true", async () => {
    const id = (await commit("mine")).item.id!
    const call = await harness(OPERATOR)
    await call("memory_recall", recall)
    expect((await call("memory_read", { id, stats: true })).stats).toEqual({ served: 1, fired: 0, reminded: 0 })
    expect((await call("memory_list", { stats: true })).items[0].stats.served).toBe(1)
    expect((await call("memory_read", { id })).stats).toBeUndefined()
    expect((await call("memory_list", {})).items[0].stats).toBeUndefined()
  })

  it("journals one retired line per real supersede or archive", async () => {
    const a = await commit("item-a", { recall: undefined })
    const b = await commit("item-b", { recall: undefined })
    const call = await harness(SUPERVISOR)
    await call("memory_supersede", {
      id: a.item.id,
      ifRevision: a.revision,
      next: doc("item-a2", { recall: undefined }),
    })
    const archived = await call("memory_archive", { id: b.item.id, ifRevision: b.revision })
    await call("memory_archive", { id: b.item.id, ifRevision: archived.revision })
    expect((await readRecallEvents(root)).map((e) => [e.item, e.event])).toEqual([
      [a.item.id, "retired"],
      [b.item.id, "retired"],
    ])
  })
})

describe("writing an item with recall", () => {
  const attempts = async (call: Awaited<ReturnType<typeof harness>>, id: string, revision: string) => [
    await call("memory_write", { mode: "commit", item: doc("new-one") }),
    // Dropping `recall` from the stored item is refused too.
    await call("memory_write", { mode: "commit", ifRevision: revision, item: doc("kept", { id, recall: undefined }) }),
    await call("memory_supersede", { id, ifRevision: revision, next: doc("next", { recall: undefined }) }),
    await call("memory_archive", { id, ifRevision: revision }),
  ]

  it("is refused to every session, a supervisor included", async () => {
    const stored = await commit("kept")
    const call = await harness(SUPERVISOR)
    for (const result of await attempts(call, stored.item.id!, stored.revision)) {
      expect(result.error).toBe("owner_recall")
    }
    expect((await store.read(stored.item.id!))!.revision).toBe(stored.revision)
    expect(await store.list()).toHaveLength(1)
    expect((await call("memory_write", { item: doc("proposal") })).proposalId).toBeDefined()
  })

  it.each([
    ["drops recall", { recall: undefined }],
    ["archives it", { status: "archived" as const }],
  ])("stays as it is when a supervisor accepts a proposal that %s (rule 37)", async (_name, change) => {
    const stored = await commit("kept")
    const id = stored.item.id!
    const call = await harness(SUPERVISOR)
    const item = doc("kept", { id, ...change })
    const { proposalId } = await call("memory_write", { item })
    const result = await call("memory_write", {
      mode: "commit",
      fromProposal: proposalId,
      ifRevision: stored.revision,
      item,
    })
    expect(result.error).toBe("owner_recall")
    expect((await store.read(id))!.revision).toBe(stored.revision)
    expect(await store.list({ proposals: true })).toHaveLength(1)
  })

  it("protects a stored item whose recall is not in effect too", async () => {
    await mkdir(join(root, "items", "feedback"), { recursive: true })
    await writeFile(
      join(root, "items", "feedback", "mem_hand.md"),
      `---\nid: "mem_hand"\nname: "hand"\ntype: "feedback"\nrecall: { moments: ["spawn"] }\n---\n`,
    )
    const { revision } = (await store.read("mem_hand"))!
    const call = await harness(SUPERVISOR)
    expect((await call("memory_archive", { id: "mem_hand", ifRevision: revision })).error).toBe("owner_recall")
  })

  it("is refused to a call the daemon dispatches in-process, which names no session", async () => {
    const stored = await commit("kept")
    const server = await build(OPERATOR)
    const tools = inProcessTools(async () => server)
    const result = (await tools.call("memory_archive", {
      id: stored.item.id,
      ifRevision: stored.revision,
    })) as { content: Array<{ text: string }> }
    expect(JSON.parse(result.content[0]!.text).error).toBe("owner_recall")
  })

  it("is allowed to the operator calling directly", async () => {
    const call = await harness(OPERATOR)
    const written = await call("memory_write", { mode: "commit", item: doc("mine") })
    expect(written.id).toBeDefined()
    expect((await call("memory_archive", { id: written.id, ifRevision: written.revision })).status).toBe("archived")
  })

  it("never takes trust from the proposal it promotes", async () => {
    const call = await harness(OPERATOR)
    const { proposalId } = await call("memory_write", { item: doc("mine") })
    const result = await call("memory_write", {
      mode: "commit",
      fromProposal: proposalId,
      item: doc("mine", { evidence: undefined }),
    })
    expect(result).toMatchObject({ error: "validation", field: "evidence.trust" })
  })
})
