/**
 * In-flight task view: the pure builder, the `task_list` `view: "inflight"`
 * argument and `GET /tasks/inflight`.
 */

import { describe, expect, it } from "vitest"
import { Readable } from "node:stream"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { createSessionEventBus } from "../sessions/event-bus.js"
import { createTaskLedger, type TaskCaller, type TaskRecord } from "../orchestration/task-ledger.js"
import { buildInflightView, type InflightSessionSlice } from "../orchestration/task-views.js"
import { registerTaskTools } from "../orchestration/task-tools.js"
import { handleTasks } from "../http/routes/tasks.js"

const OPERATOR: TaskCaller = { kind: "operator" }
const NOW = Date.parse("2026-12-23T12:00:00.000Z")
const DAY = 86_400_000
const iso = (msLeft: number): string => new Date(NOW - msLeft).toISOString()

let seq = 0
const rec = (over: Partial<TaskRecord> & Record<string, unknown>): TaskRecord =>
  ({
    taskId: `task_${++seq}`,
    boardId: "ws:test",
    title: `task ${seq}`,
    status: "pending",
    createdBy: "operator",
    rev: 1,
    createdAt: iso(DAY),
    updatedAt: iso(DAY),
    ...over,
  }) as TaskRecord

const LIVE: InflightSessionSlice = { status: "running", label: "worker", lastActivityAt: iso(1000) }
const sessions = (map: Record<string, InflightSessionSlice>) => (id: string) => map[id]

const ids = (items: { taskId: string }[]): string[] => items.map(i => i.taskId)

describe("buildInflightView", () => {
  it("puts one task per case in the right section", () => {
    const running = rec({ status: "in_progress", owner: "live" })
    const goneOwner = rec({ status: "in_progress", owner: "ghost" })
    const retired = rec({ status: "in_progress", owner: "old" })
    const released = rec({ meta: { releasedReason: "daemon-restart", releasedAt: iso(2 * DAY) } })
    const staleHuman = rec({ status: "in_progress", owner: "human", updatedAt: iso(8 * DAY) })
    const freshHuman = rec({ status: "in_progress", owner: "operator", updatedAt: iso(DAY) })
    const approval = rec({ status: "awaiting_approval" })
    const held = rec({ hold: { kind: "needs-input", reason: "which env?", since: iso(DAY) } })
    const blocked = rec({ readiness: "waiting", blockedBy: ["x"] })
    const failedPrereq = rec({ readiness: "prereq-failed", blockedBy: ["y"] })
    const merged = rec({
      status: "in_progress",
      owner: "live",
      prs: [{ url: "https://example.test/pr/1", number: 1, state: "merged", linkedBy: "mention" }],
    })
    const done = rec({ status: "done" })

    const view = buildInflightView(
      [running, goneOwner, retired, released, staleHuman, freshHuman, approval, held, blocked, failedPrereq, merged, done],
      {
        now: NOW,
        sessions: sessions({ live: LIVE, old: { status: "running", retiredAt: iso(DAY) } }),
      },
    )

    expect(ids(view.inProgress.items).sort()).toEqual([running.taskId, freshHuman.taskId].sort())
    expect(view.inProgress.items.find(i => i.taskId === running.taskId)).toMatchObject({
      ownerName: "worker",
      lastActivityAt: LIVE.lastActivityAt,
    })
    expect(ids(view.toResume.items).sort()).toEqual(
      [goneOwner.taskId, retired.taskId, released.taskId, staleHuman.taskId].sort(),
    )
    expect(view.toResume.items.find(i => i.taskId === released.taskId)).toMatchObject({
      since: iso(2 * DAY),
      ageSeconds: 2 * 86_400,
      reason: "released: daemon-restart",
    })
    expect(ids(view.waiting.items).sort()).toEqual([approval.taskId, held.taskId].sort())
    expect(view.waiting.items.find(i => i.taskId === held.taskId)).toMatchObject({
      holdKind: "needs-input",
      reason: "which env?",
    })
    expect(ids(view.blocked.items)).toEqual([blocked.taskId])
    expect(ids(view.toDecide.items)).toEqual([failedPrereq.taskId])
    expect(ids(view.toConfirm.items)).toEqual([merged.taskId])
    expect(view.toConfirm.items[0]?.prUrl).toBe("https://example.test/pr/1")
  })

  it("honours staleDays", () => {
    const t = rec({ status: "in_progress", owner: "human", updatedAt: iso(3 * DAY) })
    expect(buildInflightView([t], { now: NOW }).toResume.total).toBe(0)
    expect(buildInflightView([t], { now: NOW, staleDays: 2 }).toResume.total).toBe(1)
  })

  it("ignores a PR that is not merged, not mention-linked, or a missing `prs`", () => {
    const open = rec({ prs: [{ url: "u", number: 1, linkedBy: "mention" }] })
    const other = rec({ prs: [{ url: "u", number: 1, state: "merged", linkedBy: "closing-word" }] })
    const unmarked = rec({ prs: [{ url: "u", number: 1, state: "merged", linkedBy: "spawn" }] })
    const none = rec({})
    const view = buildInflightView([open, other, unmarked, none], { now: NOW })
    expect(view.toConfirm.total).toBe(0)
    const viaDate = rec({ prs: [{ url: "u2", number: 2, linkedBy: "mention", mergedAt: iso(1000) }] })
    expect(ids(buildInflightView([viaDate], { now: NOW }).toConfirm.items)).toEqual([viaDate.taskId])
  })

  it("caps each section at the 20 oldest and reports the total", () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      rec({ status: "awaiting_approval", updatedAt: iso((i + 1) * 1000) }),
    )
    const view = buildInflightView(many, { now: NOW })
    expect(view.waiting.total).toBe(25)
    expect(view.waiting.items).toHaveLength(20)
    expect(view.waiting.items[0]?.taskId).toBe(many[24]?.taskId)
    expect(view.waiting.items[19]?.taskId).toBe(many[5]?.taskId)
    expect(buildInflightView(many, { now: NOW, cap: 3 }).waiting.items).toHaveLength(3)
  })
})

function harness() {
  const bus = createSessionEventBus()
  const ledger = createTaskLedger({
    registry: { get: () => undefined },
    sessionEvents: bus,
    supervisor: { attach: () => ({ policyId: "p" }), getStatus: () => undefined, onSettle: () => () => {} },
    gateRunner: async () => ({ passed: false }),
  })
  return { ledger, bus }
}

describe("a released task that is claimed again", () => {
  it("leaves toResume", () => {
    const { ledger, bus } = harness()
    const created = ledger.create({ title: "t", boardId: "ws:test" }, OPERATOR)
    if (!created.ok) throw new Error("create")
    const taskId = created.task.taskId
    const claimed = ledger.claim({ taskId, rev: created.task.rev }, { kind: "session", sessionId: "exec" })
    if (!claimed.ok) throw new Error("claim")
    bus.emit({ type: "session:exited", sessionId: "exec", status: "killed", ts: "t" })

    const before = buildInflightView(ledger.list({ boardId: "ws:test" }, OPERATOR))
    expect(ids(before.toResume.items)).toEqual([taskId])

    const released = ledger.get(taskId, OPERATOR)
    if (!released) throw new Error("get")
    const again = ledger.claim({ taskId, rev: released.rev }, { kind: "session", sessionId: "exec2" })
    if (!again.ok) throw new Error("reclaim")
    const after = buildInflightView(ledger.list({ boardId: "ws:test" }, OPERATOR), {
      sessions: sessions({ exec2: LIVE }),
    })
    expect(after.toResume.total).toBe(0)
    expect(ids(after.inProgress.items)).toEqual([taskId])
  })
})

async function http(ledger: ReturnType<typeof harness>["ledger"], path: string) {
  const req = Object.assign(Readable.from([]), { method: "GET", url: path, headers: {} }) as never
  let status = 0
  let out = ""
  const res = { writeHead: (s: number) => { status = s }, end: (c?: string) => { out = c ?? "" } } as never
  const handled = await handleTasks(req, res, path.split("?")[0]!, ledger, sessions({}))
  return { handled, status, body: JSON.parse(out) as Record<string, any> }
}

describe("GET /tasks/inflight", () => {
  it("reads the same board as GET /tasks and is read-only", async () => {
    const { ledger } = harness()
    const a = ledger.create({ title: "a", boardId: "ws:a", owner: "operator" }, OPERATOR)
    ledger.create({ title: "b", boardId: "ws:b" }, OPERATOR)
    if (!a.ok) throw new Error("create")
    const rev = a.task.rev

    const plain = await http(ledger, "/tasks?boardId=ws:a")
    const view = await http(ledger, "/tasks/inflight?boardId=ws:a&staleDays=1")
    expect(view.status).toBe(200)
    expect(view.body.boardId).toBe(plain.body.boardId)
    expect(view.body).toMatchObject({
      inProgress: { total: 0 },
      toResume: { total: 0 },
      waiting: { total: 0 },
      blocked: { total: 0 },
      toDecide: { total: 0 },
      toConfirm: { total: 0 },
    })
    expect(ledger.get(a.task.taskId, OPERATOR)?.rev).toBe(rev)
    expect(plain.body.tasks).toHaveLength(1)
  })
})

describe("manual release", () => {
  it("stamps releasedReason/releasedAt so the task lands in toResume", () => {
    const { ledger } = harness()
    const created = ledger.create({ title: "t", boardId: "ws:test" }, OPERATOR)
    if (!created.ok) throw new Error("create")
    const claimed = ledger.claim({ taskId: created.task.taskId, rev: created.task.rev }, { kind: "session", sessionId: "exec" })
    if (!claimed.ok) throw new Error("claim")
    const rev = claimed.task.rev
    const rel = ledger.update({ taskId: created.task.taskId, rev, owner: null }, OPERATOR)
    if (!rel.ok) throw new Error("release")
    expect(rel.task.meta?.releasedReason).toBe("released")
    expect(rel.task.meta?.releasedAt).toBeTruthy()
    const view = buildInflightView(ledger.list({ boardId: "ws:test" }, OPERATOR))
    expect(view.toResume.items[0]).toMatchObject({ taskId: created.task.taskId, reason: "released: released" })
  })
})

describe("task_list view inflight (MCP)", () => {
  async function connect(lookup: (id: string) => InflightSessionSlice | undefined) {
    const { ledger } = harness()
    const server = new McpServer({ name: "t", version: "0" })
    registerTaskTools(server, { ledger, sessionLookup: lookup })
    const [ct, st] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "c", version: "0" })
    await Promise.all([server.connect(st), client.connect(ct)])
    return { ledger, client }
  }
  const text = (r: unknown): string => (r as { content: { text: string }[] }).content[0]!.text

  it("returns the sections through the session lookup, unpaginated", async () => {
    const asked: string[] = []
    const { ledger, client } = await connect(id => {
      asked.push(id)
      return id === "live" ? LIVE : undefined
    })
    for (const owner of ["live", "ghost"]) {
      const c = ledger.create({ title: owner, boardId: "ws:test", owner }, OPERATOR)
      if (!c.ok) throw new Error("create")
      ledger.update({ taskId: c.task.taskId, rev: c.task.rev, status: "in_progress" }, OPERATOR)
    }
    const out = JSON.parse(text(await client.callTool({ name: "task_list", arguments: { view: "inflight", boardId: "ws:test", limit: 1 } })))
    expect(out.boardId).toBe("ws:test")
    expect(out.inProgress.items.map((i: { title: string }) => i.title)).toEqual(["live"])
    expect(out.toResume.items.map((i: { title: string }) => i.title)).toEqual(["ghost"])
    expect(asked.sort()).toEqual(["ghost", "live"])
  })

  it("refuses status / includeClosed with the view, and plain calls still list", async () => {
    const { ledger, client } = await connect(() => undefined)
    ledger.create({ title: "a", boardId: "ws:test" }, OPERATOR)
    const bad = JSON.parse(text(await client.callTool({ name: "task_list", arguments: { view: "inflight", status: "pending" } })))
    expect(bad.error).toContain("cannot be combined")
    const stale = JSON.parse(text(await client.callTool({ name: "task_list", arguments: { staleDays: 3 } })))
    expect(stale.error).toContain("staleDays")
    const plain = JSON.parse(text(await client.callTool({ name: "task_list", arguments: { boardId: "ws:test" } })))
    expect(plain.tasks).toHaveLength(1)
  })
})

describe("manual drop back to pending", () => {
  it("task_update status:pending from in_progress stamps the release", () => {
    const { ledger } = harness()
    const created = ledger.create({ title: "t", boardId: "ws:test", owner: "operator" }, OPERATOR)
    if (!created.ok) throw new Error("create")
    const started = ledger.update({ taskId: created.task.taskId, rev: created.task.rev, status: "in_progress" }, OPERATOR)
    if (!started.ok) throw new Error("start")
    const dropped = ledger.update({ taskId: created.task.taskId, rev: started.task.rev, status: "pending" }, OPERATOR)
    if (!dropped.ok) throw new Error("drop")
    expect(dropped.task.meta?.releasedReason).toBe("released")
    expect(dropped.task.meta?.releasedAt).toBeTruthy()
    expect(dropped.task.owner).toBeUndefined()
    expect(dropped.task.claimedBy).toBeUndefined()
    const view = buildInflightView(ledger.list({ boardId: "ws:test" }, OPERATOR))
    expect(ids(view.toResume.items)).toEqual([created.task.taskId])
    const again = ledger.claim({ taskId: created.task.taskId, rev: dropped.task.rev }, { kind: "session", sessionId: "exec" })
    expect(again.ok).toBe(true)
  })
})

describe("ownerless in_progress dropped to pending", () => {
  it("still emits released and stamps the release", () => {
    const { ledger, bus } = harness()
    const events: string[] = []
    bus.on("task:changed", ev => events.push(ev.change))
    const created = ledger.create({ title: "t", boardId: "ws:test", owner: "operator" }, OPERATOR)
    if (!created.ok) throw new Error("create")
    const started = ledger.update({ taskId: created.task.taskId, rev: created.task.rev, status: "in_progress" }, OPERATOR)
    if (!started.ok) throw new Error("start")
    delete started.task.owner // the live record, made ownerless
    const rev = started.task.rev
    const dropped = ledger.update({ taskId: created.task.taskId, rev, status: "pending" }, OPERATOR)
    if (!dropped.ok) throw new Error("drop")
    expect(dropped.task.meta?.releasedReason).toBe("released")
    expect(events.at(-1)).toBe("released")
  })
})

describe("GET /tasks/inflight with session descriptors", () => {
  it("sorts live vs missing vs retired owners using the descriptor shape", async () => {
    const { ledger } = harness()
    const mkTask = (owner: string): string => {
      const c = ledger.create({ title: owner, boardId: "ws:test", owner }, OPERATOR)
      if (!c.ok) throw new Error("create")
      const st = ledger.update({ taskId: c.task.taskId, rev: c.task.rev, status: "in_progress" }, OPERATOR)
      if (!st.ok) throw new Error("start")
      return c.task.taskId
    }
    const liveId = mkTask("sess_live")
    const goneId = mkTask("sess_gone")
    const retiredId = mkTask("sess_retired")
    const archivedId = mkTask("sess_archived")
    const descriptors: Record<string, Record<string, unknown>> = {
      sess_live: { id: "sess_live", kind: "claude", status: "running", alive: true, title: "Fix the build", label: "slug", renamedByUser: false, lastActivityAt: iso(1000) },
      sess_retired: { id: "sess_retired", kind: "claude", status: "running", alive: true, retiredAt: iso(DAY) },
      sess_archived: { id: "sess_archived", kind: "claude", status: "exited", alive: false, archived: true },
    }
    const lookup = (id: string) => descriptors[id] as InflightSessionSlice | undefined
    const { Readable } = await import("node:stream")
    const req = Object.assign(Readable.from([]), { method: "GET", url: "/tasks/inflight?boardId=ws:test", headers: {} }) as never
    let out = ""
    const res = { writeHead() {}, end: (c?: string) => { out = c ?? "" } } as never
    await handleTasks(req, res, "/tasks/inflight", ledger, lookup)
    const body = JSON.parse(out) as Record<string, any>
    expect(body.inProgress.items.map((i: { taskId: string }) => i.taskId)).toEqual([liveId])
    expect(body.inProgress.items[0].ownerName).toBe("Fix the build")
    expect(body.toResume.items.map((i: { taskId: string }) => i.taskId).sort()).toEqual([goneId, retiredId, archivedId].sort())
    expect(body.toResume.items.find((i: { taskId: string }) => i.taskId === goneId).reason).toBe("owner-gone")
  })
})
