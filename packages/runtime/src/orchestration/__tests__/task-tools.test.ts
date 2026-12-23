/**
 * Unit tests for the task_* MCP tools (task-tools.ts): the 4 tools over a
 * FAKE ledger + scoped-caller identity. Drives the REAL registered
 * handlers through an in-memory MCP client (the policy-list test idiom) —
 * what's under test is the tool layer: caller derivation (operator vs
 * scoped session vs unbound scope), the "self" owner sugar, argument
 * passthrough, the first-class conflict reply, and the handshake-safe
 * no-ledger error. The ledger's own semantics live in task-ledger.test.ts.
 */

import { describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerTaskTools } from "../task-tools.js"
import type {
  TaskCaller,
  TaskCreateInput,
  TaskLedger,
  TaskListFilter,
  TaskRecord,
  TaskUpdateInput,
  TaskWriteResult,
} from "../task-ledger.js"

// ── Fixtures ──────────────────────────────────────────────────────────

const T0 = "2026-07-22T10:00:00.000Z"

function record(over: Partial<TaskRecord> = {}): TaskRecord {
  return {
    taskId: "task_1",
    boardId: "tree:root",
    title: "t",
    status: "pending",
    createdBy: "sup",
    rev: 0,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  }
}

interface RecordedCall {
  verb: "create" | "list" | "claim" | "update"
  input: TaskCreateInput | TaskListFilter | { taskId: string; rev: number } | TaskUpdateInput | undefined
  caller: TaskCaller
}

/** A ledger that records every call and answers canned results — the tool
 *  layer is under test, not the state machine. */
function fakeLedger(
  results: {
    create?: TaskWriteResult
    claim?: TaskWriteResult
    update?: TaskWriteResult
  } = {},
  taskOverrides: Partial<TaskRecord> = {},
): { ledger: TaskLedger; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  const task = record(taskOverrides)
  const ledger: TaskLedger = {
    create(input, caller) {
      calls.push({ verb: "create", input, caller })
      return results.create ?? { ok: true, task }
    },
    list(filter, caller) {
      calls.push({ verb: "list", input: filter, caller })
      return [task]
    },
    get: () => task,
    claim(input, caller) {
      calls.push({ verb: "claim", input, caller })
      if (results.claim) return results.claim
      // Mirror the real ledger's CAS write: the owner is the caller's id and
      // a session caller is appended to `sessions`.
      const owner = caller.kind === "session" ? caller.sessionId : "operator"
      task.owner = owner
      task.status = "in_progress"
      task.rev = input.rev + 1
      if (caller.kind === "session") {
        task.sessions = [...(task.sessions ?? []), caller.sessionId]
      }
      return { ok: true, task }
    },
    update(input, caller) {
      calls.push({ verb: "update", input, caller })
      if (results.update) return results.update
      // Mirror the ledger's manager/owner gate: the operator and a delegate
      // session may update any task; a plain session only its own.
      const actsAsOperator = caller.kind === "operator" || caller.actsAsOperator === true
      const owns = caller.kind === "session" && caller.sessionId === task.owner
      if (!actsAsOperator && !owns) {
        return {
          ok: false,
          conflict: false,
          error: "only the task's owner, its creator, or the operator may update it",
        }
      }
      if (input.status !== undefined) task.status = input.status
      if (input.owner !== undefined) task.owner = input.owner ?? undefined
      task.rev = input.rev + 1
      return { ok: true, task }
    },
    linkApproval: () => ({ ok: true, task }),
    resolveBoardId: (caller, explicit) =>
      explicit ?? (caller.kind === "session" ? `tree:${caller.sessionId}` : "ws:default"),
    snapshot: () => [task],
    dispose() {},
  }
  return { ledger, calls }
}

async function client(opts: {
  ledger?: TaskLedger
  callerScope?: { ownerSessionId?: string }
  callerSessionId?: string
  isOperatorDelegate?: (sessionId: string) => boolean
}): Promise<Client> {
  const server = new McpServer({ name: "task-tools-server", version: "0.0.0" })
  registerTaskTools(server, {
    ...(opts.ledger ? { ledger: opts.ledger } : {}),
    ...(opts.callerScope ? { callerScope: opts.callerScope } : {}),
    ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
    ...(opts.isOperatorDelegate ? { isOperatorDelegate: opts.isOperatorDelegate } : {}),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const mcp = new Client({ name: "task-tools-client", version: "0.0.0" })
  await mcp.connect(clientTransport)
  return mcp
}

/** Parse the JSON text block out of a tool reply, structurally (the SDK
 *  types `content` as unknown — narrow, don't assert). */
function payloadOf(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const blocks = "content" in result ? result.content : undefined
  if (!Array.isArray(blocks)) throw new Error("tool reply has no content array")
  for (const block of blocks) {
    if (typeof block !== "object" || block === null) continue
    if (!("type" in block) || block.type !== "text") continue
    if (!("text" in block) || typeof block.text !== "string") continue
    const parsed: unknown = JSON.parse(block.text)
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return { ...parsed }
    }
    throw new Error(`tool reply was not a JSON object: ${block.text}`)
  }
  throw new Error("tool reply had no text block")
}

async function call(
  mcp: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return payloadOf(await mcp.callTool({ name, arguments: args }))
}

// ── Registration ──────────────────────────────────────────────────────

describe("registration", () => {
  it("registers the four task tools and the steward status tool", async () => {
    const { ledger } = fakeLedger()
    const mcp = await client({ ledger })
    const names = (await mcp.listTools()).tools.map(t => t.name).sort()
    expect(names).toEqual(["task_claim", "task_create", "task_list", "task_steward_status", "task_update"])
    await mcp.close()
  })

  it("without a ledger the tools still register and answer a structured error (handshake-safe)", async () => {
    const mcp = await client({})
    expect((await mcp.listTools()).tools).toHaveLength(5)
    for (const [name, args] of [
      ["task_create", { title: "t" }],
      ["task_list", {}],
      ["task_claim", { taskId: "task_1", rev: 0 }],
      ["task_update", { taskId: "task_1", rev: 0 }],
    ] as const) {
      expect((await call(mcp, name, { ...args })).error).toBe("task ledger not available")
    }
    await mcp.close()
  })
})

// ── Caller identity ───────────────────────────────────────────────────

describe("caller identity", () => {
  it("root context (no scope) acts as the operator", async () => {
    const { ledger, calls } = fakeLedger()
    const mcp = await client({ ledger })
    await call(mcp, "task_create", { title: "t" })
    await call(mcp, "task_list", {})
    await call(mcp, "task_claim", { taskId: "task_1", rev: 0 })
    await call(mcp, "task_update", { taskId: "task_1", rev: 0, note: "n" })
    expect(calls.map(c => c.caller)).toEqual([
      { kind: "operator" },
      { kind: "operator" },
      { kind: "operator" },
      { kind: "operator" },
    ])
    await mcp.close()
  })

  it("a bound scope acts as its owner session — ACL + board default follow", async () => {
    const { ledger, calls } = fakeLedger()
    const mcp = await client({ ledger, callerScope: { ownerSessionId: "sess_x" } })
    await call(mcp, "task_claim", { taskId: "task_1", rev: 3 })
    expect(calls).toEqual([
      {
        verb: "claim",
        input: { taskId: "task_1", rev: 3 },
        caller: { kind: "session", sessionId: "sess_x" },
      },
    ])
    // The echoed default board is derived from that identity.
    const listed = await call(mcp, "task_list", {})
    expect(listed.boardId).toBe("tree:sess_x")
    await mcp.close()
  })

  it("root context with no scope stamps the operator as the claim owner (non-regression)", async () => {
    const { ledger } = fakeLedger()
    const mcp = await client({ ledger })
    const payload = await call(mcp, "task_claim", { taskId: "task_1", rev: 0 })
    expect(payload.task).toMatchObject({ owner: "operator" })
    await mcp.close()
  })

  it("a root /mcp callerSessionId attributes the claim to that session", async () => {
    const { ledger, calls } = fakeLedger()
    const mcp = await client({ ledger, callerSessionId: "sess_x" })
    const payload = await call(mcp, "task_claim", { taskId: "task_1", rev: 0 })
    expect(calls[0]?.caller).toEqual({ kind: "session", sessionId: "sess_x" })
    expect(payload.task).toMatchObject({ owner: "sess_x", sessions: ["sess_x"] })
    await mcp.close()
  })

  it("a bound scope outranks a callerSessionId (scope wins)", async () => {
    const { ledger, calls } = fakeLedger()
    const mcp = await client({
      ledger,
      callerScope: { ownerSessionId: "sess_scope" },
      callerSessionId: "sess_x",
    })
    const payload = await call(mcp, "task_claim", { taskId: "task_1", rev: 0 })
    expect(calls[0]?.caller).toEqual({ kind: "session", sessionId: "sess_scope" })
    expect(payload.task).toMatchObject({ owner: "sess_scope" })
    await mcp.close()
  })

  it("a configured operator delegate keeps operator rights while attributed to the session", async () => {
    const { ledger, calls } = fakeLedger({}, { createdBy: "operator" })
    const mcp = await client({
      ledger,
      callerSessionId: "sess_x",
      isOperatorDelegate: id => id === "sess_x",
    })
    const claimed = await call(mcp, "task_claim", { taskId: "task_1", rev: 0 })
    expect(claimed.task).toMatchObject({ owner: "sess_x", sessions: ["sess_x"] })
    const cancelled = await call(mcp, "task_update", {
      taskId: "task_1",
      rev: 1,
      status: "cancelled",
    })
    expect(cancelled.error).toBeUndefined()
    expect(cancelled.task).toMatchObject({ status: "cancelled" })
    expect(calls[0]?.caller).toEqual({
      kind: "session",
      sessionId: "sess_x",
      actsAsOperator: true,
    })
    await mcp.close()
  })

  it("an UNLISTED callerSessionId cannot manage an operator task", async () => {
    const { ledger } = fakeLedger({}, { createdBy: "operator" })
    const mcp = await client({ ledger, callerSessionId: "sess_x" })
    const cancelled = await call(mcp, "task_update", {
      taskId: "task_1",
      rev: 0,
      status: "cancelled",
    })
    expect(cancelled.error).toContain("owner")
    await mcp.close()
  })

  it("a root callerSessionId defaults task_list to the session's tree board", async () => {
    const { ledger } = fakeLedger()
    const mcp = await client({ ledger, callerSessionId: "sess_x" })
    const listed = await call(mcp, "task_list", {})
    expect(listed.boardId).toBe("tree:sess_x")
    await mcp.close()
  })

  it("an unbound scope can act as nobody", async () => {
    const { ledger, calls } = fakeLedger()
    const mcp = await client({ ledger, callerScope: {} })
    for (const [name, args] of [
      ["task_create", { title: "t" }],
      ["task_list", {}],
      ["task_claim", { taskId: "task_1", rev: 0 }],
      ["task_update", { taskId: "task_1", rev: 0 }],
    ] as const) {
      const payload = await call(mcp, name, { ...args })
      expect(payload.error).toContain("not yet bound")
    }
    expect(calls).toEqual([])
    await mcp.close()
  })
})

// ── Argument passthrough ──────────────────────────────────────────────

describe("argument passthrough", () => {
  it("task_create forwards the full shape, verify gate included", async () => {
    const { ledger, calls } = fakeLedger()
    const mcp = await client({ ledger })
    await call(mcp, "task_create", {
      title: "wire it",
      description: "d",
      boardId: "sprint-42",
      blockedBy: ["task_0"],
      verify: { command: "pnpm", args: ["test"] },
      meta: { prUrl: "https://example.test/pr/1" },
    })
    expect(calls[0]).toEqual({
      verb: "create",
      input: {
        title: "wire it",
        description: "d",
        boardId: "sprint-42",
        blockedBy: ["task_0"],
        verify: { command: "pnpm", args: ["test"] },
        meta: { prUrl: "https://example.test/pr/1" },
      },
      caller: { kind: "operator" },
    })
    await mcp.close()
  })

  it('owner:"self" resolves to the calling session (operator → "operator")', async () => {
    const scoped = fakeLedger()
    const scopedMcp = await client({
      ledger: scoped.ledger,
      callerScope: { ownerSessionId: "sess_x" },
    })
    await call(scopedMcp, "task_create", { title: "mine", owner: "self" })
    expect(scoped.calls[0]?.input).toEqual({ title: "mine", owner: "sess_x" })
    await scopedMcp.close()

    const root = fakeLedger()
    const rootMcp = await client({ ledger: root.ledger })
    await call(rootMcp, "task_create", { title: "mine", owner: "self" })
    expect(root.calls[0]?.input).toEqual({ title: "mine", owner: "operator" })
    // …and a literal owner passes through untouched.
    await call(rootMcp, "task_create", { title: "th", owner: "sess_y" })
    expect(root.calls[1]?.input).toEqual({ title: "th", owner: "sess_y" })
    await rootMcp.close()
  })

  it("task_update forwards status/edit/release/evidence fields verbatim", async () => {
    const { ledger, calls } = fakeLedger()
    const mcp = await client({ ledger })
    await call(mcp, "task_update", {
      taskId: "task_1",
      rev: 4,
      status: "done",
      evidence: { policyId: "plc_1" },
      note: "gated elsewhere",
    })
    await call(mcp, "task_update", { taskId: "task_1", rev: 5, owner: null })
    expect(calls[0]?.input).toEqual({
      taskId: "task_1",
      rev: 4,
      status: "done",
      evidence: { policyId: "plc_1" },
      note: "gated elsewhere",
    })
    expect(calls[1]?.input).toEqual({ taskId: "task_1", rev: 5, owner: null })
    await mcp.close()
  })
})

// ── Result rendering ──────────────────────────────────────────────────

describe("result rendering", () => {
  it("a claim conflict is a FIRST-CLASS reply: {conflict:true, current}", async () => {
    const current = record({ owner: "sess_other", status: "in_progress", rev: 2 })
    const { ledger } = fakeLedger({
      claim: { ok: false, conflict: true, current },
    })
    const mcp = await client({ ledger })
    const payload = await call(mcp, "task_claim", { taskId: "task_1", rev: 0 })
    expect(payload.conflict).toBe(true)
    expect(payload.current).toMatchObject({ owner: "sess_other", rev: 2 })
    await mcp.close()
  })

  it("a Tier-1 done surfaces verifying:true alongside the (unmoved) task", async () => {
    const task = record({ status: "in_progress", owner: "sess_x", rev: 1 })
    const { ledger } = fakeLedger({ update: { ok: true, task, verifying: true } })
    const mcp = await client({ ledger })
    const payload = await call(mcp, "task_update", {
      taskId: "task_1",
      rev: 1,
      status: "done",
    })
    expect(payload.verifying).toBe(true)
    expect(payload.task).toMatchObject({ status: "in_progress" })
    await mcp.close()
  })

  it("a refusal renders as {error}", async () => {
    const { ledger } = fakeLedger({
      update: { ok: false, conflict: false, error: "invalid transition pending → done" },
    })
    const mcp = await client({ ledger })
    const payload = await call(mcp, "task_update", { taskId: "task_1", rev: 0, status: "done" })
    expect(payload.error).toBe("invalid transition pending → done")
    await mcp.close()
  })
})

// ── Pagination (PR-8) ─────────────────────────────────────────────────

describe("task_list pagination", () => {
  it("page-walk with limit=2 covers exactly the unpaginated list; the default call is unchanged", async () => {
    const { ledger } = fakeLedger()
    const three = [
      record({ taskId: "task_1" }),
      record({ taskId: "task_2", title: "second" }),
      record({ taskId: "task_3", title: "third" }),
    ]
    const mcp = await client({ ledger: { ...ledger, list: () => three } })

    // Default call unchanged: the pre-pagination envelope, no page fields.
    const unpaginated = await call(mcp, "task_list", {})
    expect(unpaginated.boardId).toBe("ws:default")
    expect(Array.isArray(unpaginated.tasks)).toBe(true)
    expect(unpaginated.items).toBeUndefined()
    expect(unpaginated.total).toBeUndefined()

    // Page-walk: the union of pages equals the unpaginated list exactly.
    const union: Array<{ taskId: string }> = []
    let cursor: string | undefined
    do {
      const page = await call(mcp, "task_list", {
        limit: 2,
        ...(cursor ? { cursor } : {}),
      })
      expect(page.total).toBe(3)
      union.push(...(page.items as Array<{ taskId: string }>))
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined
    } while (cursor)
    expect(union.map(t => t.taskId)).toEqual(three.map(t => t.taskId))

    await mcp.close()
  })
})
