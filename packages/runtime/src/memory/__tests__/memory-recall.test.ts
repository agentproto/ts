/**
 * `memory_recall`, `stats: true`, the `retired` journal line, and who may
 * write an item with an owner `recall` (AIP-72 sections 9 and 11). A real
 * `FilesMemoryStore` over a temp dir and the MCP in-memory transport.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"
import { FilesMemoryStore, readRecallEvents, renderRecallBlock, type MemoryDocument } from "@agentproto/memory"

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

  it("scopes by the recorded anchors, never by the role name a session with no agent carries", async () => {
    const role = (await commit("role-item", { tags: ["agent:executor"] })).item.id!
    const mine = (await commit("project-item", { tags: ["project:acme"] })).item.id!
    // What a spawn with no manifest records: agentSlug is the role name.
    const caller = resolveMemoryCaller("s", () => ({
      role: "executor",
      agentSlug: "executor",
      memoryRecallAnchors: "project:acme",
    }))
    const call = await harness(caller)
    const result = await call("memory_recall", recall)
    expect(result.items).toEqual([mine])
    expect(result.items).not.toContain(role)
  })

  it("leaves every checked item out of an outgoing block, and reports warn and enforce once", async () => {
    const add = async (slug: string, mode?: "warn" | "enforce") =>
      (
        await commit(slug, {
          recall: { moments: ["outgoing", "owner-turn"], check: { forbid: ["asap"], ...(mode ? { mode } : {}) } },
        })
      ).item.id!
    const shadow = await add("by-default")
    const warned = await add("on-warn", "warn")
    const enforced = await add("on-enforce", "enforce")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const call = await harness(OPERATOR)
      const outgoing = { moment: "outgoing", text: "asap" }
      expect(await call("memory_recall", outgoing)).toMatchObject({ block: null, items: [], skipped: [] })
      await call("memory_recall", outgoing)
      expect(await readRecallEvents(root)).toEqual([])
      const lines = warn.mock.calls.map((c) => String(c[0]))
      expect(lines.filter((l) => l.includes(shadow))).toEqual([])
      expect(lines.filter((l) => l.includes(warned))).toEqual([
        expect.stringContaining("check mode warn is not carried out by this host, treated as shadow"),
      ])
      expect(lines.filter((l) => l.includes(enforced))).toHaveLength(1)
      expect((await call("memory_recall", recall)).items).toHaveLength(3)
    } finally {
      warn.mockRestore()
    }
  })

  it("refuses a text over 10,000 code points instead of cutting it", async () => {
    const server = await build(OPERATOR)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "test", version: "0.0.1" })
    await client.connect(clientTransport)
    const send = async (length: number, char = "a") =>
      (await client.callTool({
        name: "memory_recall",
        arguments: { moment: "owner-turn", text: char.repeat(length) },
      })) as { isError?: boolean }
    // Outside the BMP one code point is two UTF-16 units.
    for (const char of ["a", "\u{1F600}"]) {
      expect((await send(10_000, char)).isError).toBeFalsy()
      expect((await send(10_001, char)).isError).toBe(true)
    }
  })

  it("does not report as too large an item the block holds", async () => {
    // Long enough not to fit beside a count line, short enough to fit alone.
    const sized = (n: number) => doc("fits", { id: "mem_fits", description: "x".repeat(n) })
    const n = Array.from({ length: 700 }, (_, i) => 1400 + i).find((n) => {
      const block = renderRecallBlock([sized(n)])
      return block?.included.length === 1 && block.tooLarge.length === 1
    })!
    await store.write(sized(n), { mode: "commit" })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const call = await harness(OPERATOR)
      const result = await call("memory_recall", recall)
      expect(result).toMatchObject({ items: ["mem_fits"], tooLarge: ["mem_fits"] })
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("mem_fits"))).toEqual([])
    } finally {
      warn.mockRestore()
    }
  })

  it("tells the host once per item, revision and reason, without item content", async () => {
    const bad = await commit("big", { description: "secret words ".repeat(300) })
    const id = bad.item.id!
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const call = await harness(OPERATOR)
      await call("memory_recall", recall)
      await call("memory_recall", recall)
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes(id))
      expect(lines).toEqual([`[memory-recall] item ${id} (revision ${bad.revision.slice(0, 12)}): too_large`])
    } finally {
      warn.mockRestore()
    }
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

  it("still lists and reads, with the reason and no counts, when the journal cannot be read", async () => {
    const id = (await commit("mine")).item.id!
    await mkdir(join(root, "recall", "journal.jsonl"), { recursive: true })
    const call = await harness(OPERATOR)
    const statsUnavailable = "the recall journal could not be read (EISDIR)"
    const read = await call("memory_read", { id, stats: true })
    expect(read).toMatchObject({ item: { id }, statsUnavailable })
    expect(read.stats).toBeUndefined()
    for (const full of [false, true]) {
      const [row] = (await call("memory_list", { stats: true, full })).items
      expect(row.statsUnavailable).toBe(statsUnavailable)
      expect(row.stats).toBeUndefined()
    }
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

  it.each([
    ["memory_archive", {}],
    ["memory_supersede", { next: doc("next", { recall: undefined }) }],
    ["memory_write", { mode: "commit" }],
  ])("conflicts when the item gains recall between the guard and the %s", async (tool, args) => {
    const plain = await commit("plain", { recall: undefined })
    const id = plain.item.id!
    const path = join(root, "items", "feedback", `${id}.md`)
    // What the operator writes in between, and so the revision a session could name.
    const changed = `---\nid: "${id}"\nname: "plain"\ntype: "feedback"\nrecall: { moments: ["spawn"] }\n---\n`
    const revision = createHash("sha256").update(changed).digest("hex")
    class Raced extends FilesMemoryStore {
      override async read(itemId: string) {
        const record = await super.read(itemId)
        await writeFile(path, changed)
        return record
      }
    }
    store = new Raced({ root })
    const call = await harness(SUPERVISOR)
    const item = tool === "memory_write" ? { item: doc("plain", { id, recall: undefined }) } : { id }
    const result = await call(tool, { ...args, ...item, ifRevision: revision })
    expect(result).toMatchObject({ error: "conflict", expectedRevision: revision, actualRevision: revision })
    expect((await new FilesMemoryStore({ root }).read(id))!.revision).toBe(revision)
    expect(await new FilesMemoryStore({ root }).list()).toHaveLength(1)
  })

  it("still refuses a retirement with no ifRevision", async () => {
    const plain = await commit("plain", { recall: undefined })
    const call = await harness(SUPERVISOR)
    expect((await call("memory_archive", { id: plain.item.id })).error).toBe("conflict")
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
