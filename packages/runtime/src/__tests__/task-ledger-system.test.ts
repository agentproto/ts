/**
 * Task ledger system-write primitives: applySystem / applySystemBatch,
 * readiness, evidence verification, closedReason, idempotency, hold,
 * release bookkeeping, and the "no public surface" guarantee.
 */

import { describe, expect, it } from "vitest"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { createSessionEventBus, type TaskChangedEvent } from "../sessions/event-bus.js"
import { createTaskLedger, readiness, type TaskCaller, type TaskRecord } from "../orchestration/task-ledger.js"
import { registerTaskTools } from "../orchestration/task-tools.js"
import { handleTasks } from "../http/routes/tasks.js"
import { createActivityProjector } from "../orchestration/activities.js"

const OPERATOR: TaskCaller = { kind: "operator" }
const session = (sessionId: string): TaskCaller => ({ kind: "session", sessionId })

function harness(extra: { persistPath?: string; systemActorId?: string } = {}) {
  const bus = createSessionEventBus()
  const seen: TaskChangedEvent[] = []
  bus.on("task:changed", ev => seen.push(ev))
  const ledger = createTaskLedger({
    registry: { get: () => undefined },
    sessionEvents: bus,
    supervisor: { attach: () => ({ policyId: "p" }), getStatus: () => undefined, onSettle: () => () => {} },
    gateRunner: async () => ({ passed: false }),
    ...extra,
  })
  return { ledger, bus, seen }
}

function mk(ledger: ReturnType<typeof harness>["ledger"], input: Parameters<typeof ledger.create>[0] = { title: "t" }, caller = OPERATOR): TaskRecord {
  const r = ledger.create(input, caller)
  if (!r.ok) throw new Error("create failed")
  return { ...r.task } // a snapshot: the ledger mutates its own record in place
}

const EVIDENCE = { source: "pr-merged", ref: "https://example.test/pr/1" } as const

describe("applySystem", () => {
  it("refuses pending -> done without evidence, accepts it with evidence", () => {
    const { ledger, seen } = harness()
    const t = mk(ledger)
    const refused = ledger.applySystem(t.taskId, { status: "done" }, { rev: t.rev })
    expect(refused).toMatchObject({ ok: false, stale: false })
    expect(ledger.get(t.taskId, OPERATOR)?.status).toBe("pending")
    // the caller-facing verb still cannot go pending -> done
    expect(ledger.update({ taskId: t.taskId, rev: t.rev, status: "done" }, OPERATOR)).toMatchObject({ ok: false })

    const ok = ledger.applySystem(t.taskId, { status: "done" }, { rev: t.rev, evidence: EVIDENCE, reason: "merged" })
    expect(ok.ok).toBe(true)
    const got = ledger.get(t.taskId, OPERATOR)
    expect(got?.status).toBe("done")
    expect(got?.verification).toMatchObject({ kind: "evidence", source: "pr-merged", ref: EVIDENCE.ref, by: "system" })
    expect(seen.at(-1)).toMatchObject({ change: "status", actor: "system", actorId: "system" })
  })

  it("uses the actor id fixed at construction", () => {
    const { ledger, seen } = harness({ systemActorId: "steward" })
    const t = mk(ledger)
    ledger.applySystem(t.taskId, { status: "cancelled", closedReason: "stale" }, { rev: t.rev })
    expect(seen.at(-1)).toMatchObject({ actor: "system", actorId: "steward" })
    expect(ledger.get(t.taskId, OPERATOR)).toMatchObject({ status: "cancelled", closedReason: "stale" })
  })

  const refuses = (
    setup: (ledger: ReturnType<typeof harness>["ledger"], t: TaskRecord) => number,
    opts: { expect?: { blockedBy?: string }; blockedBy?: string[] },
    reason: string,
  ): void => {
    const { ledger, seen } = harness()
    const t = mk(ledger, { title: "t", ...(opts.blockedBy ? { blockedBy: opts.blockedBy } : {}) })
    const rev = setup(ledger, t)
    const res = ledger.applySystem(t.taskId, { status: "done" }, { rev, evidence: EVIDENCE, ...(opts.expect ? { expect: opts.expect } : {}) })
    expect(res).toMatchObject({ ok: false, stale: true, reason })
    expect(ledger.get(t.taskId, OPERATOR)).toMatchObject({ status: "pending", rev: t.rev + (reason === "link-missing" ? 0 : 1) })
    expect(ledger.get(t.taskId, OPERATOR)?.verification).toBeUndefined()
    expect(seen.filter(e => e.actor === "system")).toHaveLength(0)
  }

  it("refuses a stale rev, writing nothing", () => {
    // The decision was taken at `t.rev`; the task is edited before the write lands.
    refuses((ledger, t) => {
      ledger.update({ taskId: t.taskId, rev: t.rev, title: "edited" }, OPERATOR)
      return t.rev
    }, {}, "rev")
  })

  it("refuses a task that turned human-owned in between, writing nothing", () => {
    refuses((ledger, t) => {
      ledger.update({ taskId: t.taskId, rev: t.rev, owner: "human" }, OPERATOR)
      return t.rev + 1
    }, {}, "human-owner")
  })

  it("refuses a task put on hold in between, writing nothing", () => {
    refuses((ledger, t) => {
      ledger.update({ taskId: t.taskId, rev: t.rev, hold: { kind: "needs-input", reason: "asks" } }, OPERATOR)
      return t.rev + 1
    }, {}, "hold")
  })

  it("refuses when the expected link is gone, writing nothing", () => {
    refuses((_ledger, t) => t.rev, { blockedBy: ["x"], expect: { blockedBy: "y" } }, "link-missing")
  })

  it("refuses an unknown task", () => {
    const { ledger } = harness()
    expect(ledger.applySystem("nope", { status: "done" }, { rev: 0, evidence: EVIDENCE })).toMatchObject({ stale: true, reason: "not-found" })
  })

  it("closes an in_progress task to done with evidence, owner untouched like a normal close", () => {
    const { ledger } = harness()
    const t = mk(ledger)
    const claimed = ledger.claim({ taskId: t.taskId, rev: t.rev }, session("s1"))
    if (!claimed.ok) throw new Error("claim")
    const rev = claimed.task.rev
    expect(ledger.applySystem(t.taskId, { status: "done" }, { rev })).toMatchObject({ ok: false, stale: false })
    expect(ledger.get(t.taskId, OPERATOR)?.status).toBe("in_progress")
    expect(ledger.applySystem(t.taskId, { status: "done" }, { rev: rev + 1, evidence: EVIDENCE })).toMatchObject({ ok: false, stale: true, reason: "rev" })
    expect(ledger.applySystem(t.taskId, { status: "done" }, { rev, evidence: EVIDENCE }).ok).toBe(true)
    const got = ledger.get(t.taskId, OPERATOR)
    expect(got).toMatchObject({ status: "done", owner: "s1", verification: { kind: "evidence" } })
    expect(got?.closedAt).toBeDefined()
  })

  it("refuses a task that is already closed", () => {
    const { ledger } = harness()
    const t = mk(ledger)
    ledger.update({ taskId: t.taskId, rev: t.rev, status: "cancelled" }, OPERATOR)
    expect(ledger.applySystem(t.taskId, { status: "done" }, { rev: t.rev + 1, evidence: EVIDENCE })).toMatchObject({ stale: true, reason: "not-open" })
  })
})

describe("applySystemBatch", () => {
  it("200 closures emit ONE bulk event and cause ONE activity re-projection", () => {
    const { ledger, bus, seen } = harness()
    const tasks = Array.from({ length: 200 }, (_, i) => mk(ledger, { title: `t${i}` }))
    let projections = 0
    createActivityProjector({
      registry: { list: () => { projections++; return [] } },
      sessionEvents: bus,
      supervisor: { list: () => [] },
      taskLedger: { snapshot: () => [] },
    })
    seen.length = 0
    const before = projections
    const results = ledger.applySystemBatch(
      tasks.map(t => ({ taskId: t.taskId, change: { status: "done" as const }, opts: { rev: t.rev, evidence: EVIDENCE } })),
    )
    expect(results.every(r => r.ok)).toBe(true)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ change: "bulk", actor: "system" })
    expect(seen[0]?.taskIds).toHaveLength(200)
    expect(projections - before).toBe(1)
  })

  it("emits one bulk event per board with the real boardId and that board's ids", () => {
    const { ledger, seen } = harness()
    const a1 = mk(ledger, { title: "a1", boardId: "ws:a" })
    const a2 = mk(ledger, { title: "a2", boardId: "ws:a" })
    const b1 = mk(ledger, { title: "b1", boardId: "ws:b" })
    seen.length = 0
    ledger.applySystemBatch([a1, b1, a2].map(t => ({ taskId: t.taskId, change: { status: "done" as const }, opts: { rev: t.rev, evidence: EVIDENCE } })))
    const bulk = seen.filter(e => e.change === "bulk")
    expect(bulk).toHaveLength(2)
    expect(bulk.map(e => e.boardId).sort()).toEqual(["ws:a", "ws:b"])
    expect(bulk.find(e => e.boardId === "ws:a")?.taskIds).toEqual([a1.taskId, a2.taskId])
    expect(bulk.find(e => e.boardId === "ws:b")?.taskIds).toEqual([b1.taskId])
    expect(seen.some(e => e.boardId === "*")).toBe(false)
  })

  it("applies per-item checks and skips the event when nothing applied", () => {
    const { ledger, seen } = harness()
    const a = mk(ledger)
    const b = mk(ledger)
    seen.length = 0
    const res = ledger.applySystemBatch([
      { taskId: a.taskId, change: { status: "done" }, opts: { rev: a.rev, evidence: EVIDENCE } },
      { taskId: b.taskId, change: { status: "done" }, opts: { rev: 99, evidence: EVIDENCE } },
    ])
    expect(res.map(r => r.ok)).toEqual([true, false])
    expect(seen[0]?.taskIds).toEqual([a.taskId])
    seen.length = 0
    ledger.applySystemBatch([{ taskId: b.taskId, change: { status: "done" }, opts: { rev: 99, evidence: EVIDENCE } }])
    expect(seen).toHaveLength(0)
  })
})

describe("no public surface for applySystem", () => {
  it("no task tool and no /tasks route touches applySystem", async () => {
    const touched: string[] = []
    const { ledger: real } = harness()
    const guarded = new Proxy(real, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && prop.toLowerCase().includes("system")) touched.push(prop)
        return Reflect.get(target, prop, receiver)
      },
    })
    const server = new McpServer({ name: "t", version: "0" })
    registerTaskTools(server, { ledger: guarded })
    const [ct, st] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "c", version: "0" })
    await Promise.all([server.connect(st), client.connect(ct)])
    const names = (await client.listTools()).tools.map(t => t.name)
    expect(names.filter(n => /system/i.test(n))).toEqual([])
    const created = await client.callTool({ name: "task_create", arguments: { title: "x" } })
    expect(JSON.stringify(created)).toContain("task_")
    // a smuggled parameter is not a way in either
    await client.callTool({ name: "task_update", arguments: { taskId: "task_x", rev: 0, applySystem: true, actorId: "x" } }).catch(() => {})

    for (const [method, path, body] of [
      ["GET", "/tasks", undefined],
      ["POST", "/tasks", { title: "y" }],
      ["GET", "/tasks/task_x", undefined],
      ["PATCH", "/tasks/task_x", { rev: 0, applySystem: true }],
      ["POST", "/tasks/system", { title: "z" }],
      ["POST", "/tasks/task_x/system", {}],
    ] as const) {
      const { Readable } = await import("node:stream")
      const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), { method, url: path, headers: {} }) as never
      const res = { writeHead() {}, end() {} } as never
      await handleTasks(req, res, path, guarded)
    }
    expect(touched).toEqual([])
  })
})

describe("readiness", () => {
  it("is ready / waiting / prereq-failed from prerequisite statuses", () => {
    const st: Record<string, "done" | "pending" | "cancelled"> = { d: "done", o: "pending", c: "cancelled" }
    const f = (id: string) => st[id]
    expect(readiness(undefined, f)).toBe("ready")
    expect(readiness(["d"], f)).toBe("ready")
    expect(readiness(["d", "o"], f)).toBe("waiting")
    expect(readiness(["o", "c"], f)).toBe("prereq-failed")
  })

  it("is surfaced on get and list", () => {
    const { ledger } = harness()
    const pre = mk(ledger, { title: "pre" })
    const t = mk(ledger, { title: "t", blockedBy: [pre.taskId] })
    expect(ledger.get(t.taskId, OPERATOR)?.readiness).toBe("waiting")
    ledger.update({ taskId: pre.taskId, rev: pre.rev, status: "cancelled" }, OPERATOR)
    expect(ledger.list(undefined, OPERATOR).find(x => x.taskId === t.taskId)?.readiness).toBe("prereq-failed")
  })
})

describe("closedReason and legacy meta.reason", () => {
  it("reads legacy meta.reason === denied as closedReason on load, without losing meta", () => {
    const dir = mkdtempSync(join(tmpdir(), "tl-"))
    const persistPath = join(dir, "tasks.json")
    writeFileSync(persistPath, JSON.stringify([
      { taskId: "task_old", boardId: "ws:default", title: "old", status: "cancelled", createdBy: "operator", rev: 3, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", meta: { reason: "denied" } },
    ]))
    const { ledger } = harness({ persistPath })
    const t = ledger.get("task_old", OPERATOR)
    expect(t?.closedReason).toBe("denied")
    expect(t?.meta?.reason).toBe("denied")
    ledger.dispose()
  })

  it("does not migrate meta.reason denied on a non-cancelled task", () => {
    const dir = mkdtempSync(join(tmpdir(), "tl-"))
    const persistPath = join(dir, "tasks.json")
    writeFileSync(persistPath, JSON.stringify([
      { taskId: "task_d", boardId: "ws:default", title: "d", status: "done", createdBy: "operator", rev: 1, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", meta: { reason: "denied" } },
    ]))
    const { ledger } = harness({ persistPath })
    expect(ledger.get("task_d", OPERATOR)?.closedReason).toBeUndefined()
    ledger.dispose()
  })

  it("an old tasks.json without any new field loads unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "tl-"))
    const persistPath = join(dir, "tasks.json")
    const old = { taskId: "task_o", boardId: "ws:default", title: "o", status: "done", createdBy: "operator", rev: 2, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", closedAt: "2026-01-02T00:00:00.000Z", verification: { kind: "human", ts: "2026-01-02T00:00:00.000Z" }, blockedBy: ["task_x"], meta: { note: "n" } }
    writeFileSync(persistPath, JSON.stringify([old]))
    const { ledger } = harness({ persistPath })
    const got = ledger.get("task_o", OPERATOR)
    expect(got).toMatchObject(old)
    expect(got?.closedReason).toBeUndefined()
    expect(got?.hold).toBeUndefined()
    ledger.dispose()
  })
})

describe("create: idempotencyKey and expiresAt", () => {
  it("the same key on an open task returns the existing task", () => {
    const { ledger } = harness()
    const a = ledger.create({ title: "a", idempotencyKey: "k" }, OPERATOR)
    const b = ledger.create({ title: "again", idempotencyKey: "k" }, OPERATOR)
    if (!a.ok || !b.ok) throw new Error("create")
    expect(b.existing).toBe(true)
    expect(b.task.taskId).toBe(a.task.taskId)
    expect(ledger.list(undefined, OPERATOR)).toHaveLength(1)
    // another board is another namespace
    const c = ledger.create({ title: "c", idempotencyKey: "k", boardId: "ws:other" }, OPERATOR)
    expect(c.ok && c.task.taskId !== a.task.taskId).toBe(true)
  })

  it("a key whose task is closed answers idempotency_key_closed", () => {
    const { ledger } = harness()
    const a = mk(ledger, { title: "a", idempotencyKey: "k" })
    ledger.update({ taskId: a.taskId, rev: a.rev, status: "cancelled" }, OPERATOR)
    expect(ledger.create({ title: "a2", idempotencyKey: "k" }, OPERATOR)).toMatchObject({
      ok: false,
      code: "idempotency_key_closed",
      taskId: a.taskId,
      status: "cancelled",
    })
  })

  it("stores expiresAt as ISO and rejects garbage", () => {
    const { ledger } = harness()
    const t = mk(ledger, { title: "e", expiresAt: "2030-01-01" })
    expect(t.expiresAt).toBe("2030-01-01T00:00:00.000Z")
    expect(ledger.create({ title: "bad", expiresAt: "soon" }, OPERATOR)).toMatchObject({ ok: false })
  })
})

describe("hold, release bookkeeping, actors", () => {
  it("hold is set and cleared by the owner, announced as flagged", () => {
    const { ledger, seen } = harness()
    const t = mk(ledger, { title: "h", boardId: "ws:b" }, session("sup"))
    const claimed = ledger.claim({ taskId: t.taskId, rev: t.rev }, session("exec"))
    if (!claimed.ok) throw new Error("claim")
    const held = ledger.update({ taskId: t.taskId, rev: claimed.task.rev, hold: { kind: "external", reason: "waiting on vendor" } }, session("exec"))
    if (!held.ok) throw new Error("hold")
    expect(held.task.hold).toMatchObject({ kind: "external", reason: "waiting on vendor" })
    expect(held.task.hold?.since).toBeDefined()
    expect(seen.at(-1)).toMatchObject({ change: "flagged", actor: "session", actorId: "exec" })
    expect(ledger.update({ taskId: t.taskId, rev: held.task.rev, hold: null }, session("stranger"))).toMatchObject({ ok: false })
    const cleared = ledger.update({ taskId: t.taskId, rev: held.task.rev, hold: null }, session("sup"))
    expect(cleared.ok && cleared.task.hold).toBeFalsy()
  })

  it("reclaiming a released task clears releasedReason and releasedAt", () => {
    const { ledger, bus, seen } = harness()
    const t = mk(ledger, { title: "r" })
    const c = ledger.claim({ taskId: t.taskId, rev: t.rev }, session("exec"))
    if (!c.ok) throw new Error("claim")
    bus.emit({ type: "session:exited", sessionId: "exec", status: "killed", ts: "2026-01-01T00:00:00.000Z" })
    const released = ledger.get(t.taskId, OPERATOR)
    expect(released?.status).toBe("pending")
    expect(released?.meta?.releasedReason).toBe("owner-session-exited")
    expect(released?.meta?.releasedAt).toBeDefined()
    expect(seen.at(-1)).toMatchObject({ change: "released", actor: "system" })
    const again = ledger.claim({ taskId: t.taskId, rev: released?.rev ?? 0 }, session("exec2"))
    if (!again.ok) throw new Error("reclaim")
    expect(again.task.meta?.releasedReason).toBeUndefined()
    expect(again.task.meta?.releasedAt).toBeUndefined()
  })

  it("operator and session writes carry their own actor", () => {
    const { ledger, seen } = harness()
    mk(ledger, { title: "o" })
    expect(seen.at(-1)).toMatchObject({ actor: "operator", actorId: "operator" })
    mk(ledger, { title: "s" }, session("s1"))
    expect(seen.at(-1)).toMatchObject({ actor: "session", actorId: "s1" })
  })
})

describe("unblocked", () => {
  it("announces each dependent that moves from waiting to ready, via a normal close", () => {
    const { ledger, seen } = harness()
    const pre = mk(ledger, { title: "pre" })
    const solo = mk(ledger, { title: "solo", blockedBy: [pre.taskId] })
    const two = mk(ledger, { title: "two", blockedBy: [pre.taskId, "task_missing"] })
    seen.length = 0
    ledger.update({ taskId: pre.taskId, rev: pre.rev, status: "in_progress", owner: "operator" }, OPERATOR)
    expect(seen.some(e => e.change === "unblocked")).toBe(false)
    const cur = ledger.get(pre.taskId, OPERATOR)!
    ledger.update({ taskId: pre.taskId, rev: cur.rev, status: "done" }, OPERATOR)
    const un = seen.filter(e => e.change === "unblocked")
    expect(un.map(e => e.taskId)).toEqual([solo.taskId])
    expect(un[0]).toMatchObject({ actor: "system", actorId: "system" })
    expect(un.some(e => e.taskId === two.taskId)).toBe(false)
  })

  it("announces through applySystem, once per dependent in a batch, and not for a cancel", () => {
    const { ledger, seen } = harness()
    const p1 = mk(ledger, { title: "p1" })
    const p2 = mk(ledger, { title: "p2" })
    const dep = mk(ledger, { title: "dep", blockedBy: [p1.taskId, p2.taskId] })
    const canc = mk(ledger, { title: "c" })
    const depOfCancel = mk(ledger, { title: "d2", blockedBy: [canc.taskId] })
    seen.length = 0
    ledger.applySystem(canc.taskId, { status: "cancelled", closedReason: "stale" }, { rev: canc.rev })
    expect(seen.some(e => e.change === "unblocked" && e.taskId === depOfCancel.taskId)).toBe(false)
    ledger.applySystemBatch([p1, p2].map(t => ({ taskId: t.taskId, change: { status: "done" as const }, opts: { rev: t.rev, evidence: EVIDENCE } })))
    expect(seen.filter(e => e.change === "unblocked" && e.taskId === dep.taskId)).toHaveLength(1)
  })
})

describe("unblocked only on a real transition", () => {
  it("does not announce a dependent that was already ready, and re-announces after a reopen", () => {
    const { ledger, seen } = harness()
    const pre = mk(ledger, { title: "pre" })
    const dep = mk(ledger, { title: "dep", blockedBy: [pre.taskId] })
    const unblocked = () => seen.filter(e => e.change === "unblocked" && e.taskId === dep.taskId)
    expect(ledger.applySystem(pre.taskId, { status: "done" }, { rev: pre.rev, evidence: EVIDENCE }).ok).toBe(true)
    expect(unblocked()).toHaveLength(1)

    // A done prerequisite does not re-announce when an unrelated task closes.
    const other = mk(ledger, { title: "other" })
    ledger.applySystem(other.taskId, { status: "done" }, { rev: other.rev, evidence: EVIDENCE })
    expect(unblocked()).toHaveLength(1)

    // Reopen the prerequisite (dependent waits again), then close it again: one more announcement.
    const done = ledger.get(pre.taskId, OPERATOR)!
    const re = ledger.update({ taskId: pre.taskId, rev: done.rev, status: "pending" }, OPERATOR)
    if (!re.ok) throw new Error("reopen")
    expect(ledger.get(dep.taskId, OPERATOR)?.readiness).toBe("waiting")
    ledger.applySystem(pre.taskId, { status: "done" }, { rev: re.task.rev, evidence: EVIDENCE })
    expect(unblocked()).toHaveLength(2)
  })

  it("a dependent whose other prerequisite is still open is not announced", () => {
    const { ledger, seen } = harness()
    const a = mk(ledger, { title: "a" })
    const b = mk(ledger, { title: "b" })
    const dep = mk(ledger, { title: "dep", blockedBy: [a.taskId, b.taskId] })
    ledger.applySystem(a.taskId, { status: "done" }, { rev: a.rev, evidence: EVIDENCE })
    expect(seen.some(e => e.change === "unblocked" && e.taskId === dep.taskId)).toBe(false)
    ledger.applySystem(b.taskId, { status: "done" }, { rev: b.rev, evidence: EVIDENCE })
    expect(seen.filter(e => e.change === "unblocked" && e.taskId === dep.taskId)).toHaveLength(1)
  })
})

describe("hold riding along a verify-gated done", () => {
  it("is announced as flagged, like a plain edit", () => {
    const { ledger, seen } = harness()
    const t = mk(ledger, { title: "v", verify: { command: "true" } })
    const c = ledger.claim({ taskId: t.taskId, rev: t.rev }, OPERATOR)
    if (!c.ok) throw new Error("claim")
    seen.length = 0
    const r = ledger.update({ taskId: t.taskId, rev: c.task.rev, status: "done", hold: { kind: "external", reason: "waiting" } }, OPERATOR)
    expect(r).toMatchObject({ ok: true, verifying: true })
    expect(seen.at(0)).toMatchObject({ change: "flagged" })
    expect(ledger.get(t.taskId, OPERATOR)?.hold).toMatchObject({ kind: "external" })
  })
})

describe("reopen", () => {
  it("clears closedReason, hold and meta.systemReason", () => {
    const { ledger } = harness()
    const t = mk(ledger)
    ledger.applySystem(t.taskId, { status: "done", closedReason: "pr-merged" }, { rev: t.rev, evidence: EVIDENCE, reason: "merged" })
    let cur = ledger.get(t.taskId, OPERATOR)!
    expect(cur).toMatchObject({ closedReason: "pr-merged", meta: { systemReason: "merged" } })
    const held = ledger.update({ taskId: t.taskId, rev: cur.rev, hold: { kind: "external", reason: "x" } }, OPERATOR)
    if (!held.ok) throw new Error("hold")
    cur = held.task
    const re = ledger.update({ taskId: t.taskId, rev: cur.rev, status: "pending" }, OPERATOR)
    if (!re.ok) throw new Error("reopen")
    expect(re.task.status).toBe("pending")
    expect(re.task.closedReason).toBeUndefined()
    expect(re.task.hold).toBeUndefined()
    expect(re.task.closedAt).toBeUndefined()
    expect(re.task.verification).toBeUndefined()
    expect(re.task.meta?.systemReason).toBeUndefined()
    expect(re.task.meta?.reopenedBy).toBe("operator")
  })
})

// ── HTTP routes and MCP tools over a real ledger ──────────────────────

async function http(ledger: ReturnType<typeof harness>["ledger"], method: string, path: string, body?: unknown) {
  const { Readable } = await import("node:stream")
  const req = Object.assign(Readable.from(body === undefined ? [] : [JSON.stringify(body)]), { method, url: path, headers: {} }) as never
  let status = 0
  let out = ""
  const res = { writeHead: (s: number) => { status = s }, end: (c?: string) => { out = c ?? "" } } as never
  const handled = await handleTasks(req, res, path.split("?")[0]!, ledger)
  return { handled, status, body: out ? (JSON.parse(out) as Record<string, any>) : {} }
}

describe("HTTP /tasks", () => {
  it("POST idempotency: 201 then 200 existing, then 409 idempotency_key_closed", async () => {
    const { ledger } = harness()
    const first = await http(ledger, "POST", "/tasks", { title: "a", idempotencyKey: "k1", expiresAt: "2030-01-01" })
    expect(first.status).toBe(201)
    expect(first.body.task.expiresAt).toBe("2030-01-01T00:00:00.000Z")
    const again = await http(ledger, "POST", "/tasks", { title: "a", idempotencyKey: "k1" })
    expect(again.status).toBe(200)
    expect(again.body).toMatchObject({ existing: true, task: { taskId: first.body.task.taskId } })
    const id = first.body.task.taskId as string
    await http(ledger, "PATCH", `/tasks/${id}`, { rev: first.body.task.rev, status: "cancelled" })
    const closed = await http(ledger, "POST", "/tasks", { title: "a", idempotencyKey: "k1" })
    expect(closed.status).toBe(409)
    expect(closed.body).toMatchObject({ code: "idempotency_key_closed", taskId: id, status: "cancelled" })
  })

  it("PATCH hold: invalid shapes are 400 invalid_hold; valid sets and null clears", async () => {
    const { ledger, seen } = harness()
    const t = mk(ledger)
    for (const bad of [{ kind: "nope", reason: "r" }, { kind: "external" }, { kind: "external", reason: "" }, "x"]) {
      const r = await http(ledger, "PATCH", `/tasks/${t.taskId}`, { rev: t.rev, hold: bad })
      expect(r.status).toBe(400)
      expect(r.body.error).toBe("invalid_hold")
    }
    const set = await http(ledger, "PATCH", `/tasks/${t.taskId}`, { rev: t.rev, hold: { kind: "needs-input", reason: "which db?" } })
    expect(set.status).toBe(200)
    expect(set.body.task.hold).toMatchObject({ kind: "needs-input", reason: "which db?" })
    expect(seen.at(-1)).toMatchObject({ change: "flagged", actor: "operator" })
    const cleared = await http(ledger, "PATCH", `/tasks/${t.taskId}`, { rev: set.body.task.rev, hold: null })
    expect(cleared.status).toBe(200)
    expect(cleared.body.task.hold).toBeUndefined()
  })
})

describe("MCP task_create", () => {
  it("idempotencyKey returns the existing task, a closed key errors, expiresAt is stored", async () => {
    const { ledger } = harness()
    const server = new McpServer({ name: "t", version: "0" })
    registerTaskTools(server, { ledger })
    const [ct, st] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "c", version: "0" })
    await Promise.all([server.connect(st), client.connect(ct)])
    const call = async (args: Record<string, unknown>) => {
      const r = (await client.callTool({ name: "task_create", arguments: args })) as { content: Array<{ text: string }> }
      return JSON.parse(r.content[0]!.text) as Record<string, any>
    }
    const a = await call({ title: "a", idempotencyKey: "k", expiresAt: "2030-06-01T00:00:00Z" })
    expect(a.task.expiresAt).toBe("2030-06-01T00:00:00.000Z")
    const b = await call({ title: "a", idempotencyKey: "k" })
    expect(b).toMatchObject({ existing: true, task: { taskId: a.task.taskId } })
    ledger.update({ taskId: a.task.taskId, rev: a.task.rev, status: "cancelled" }, OPERATOR)
    const c = await call({ title: "a", idempotencyKey: "k" })
    expect(c).toMatchObject({ code: "idempotency_key_closed", taskId: a.task.taskId, status: "cancelled" })
    expect(c.task).toBeUndefined()
  })
})

describe("MCP task_update hold validation", () => {
  it("rejects an invalid kind or an empty reason like REST invalid_hold, and accepts a valid hold", async () => {
    const { ledger } = harness()
    const t = mk(ledger)
    const server = new McpServer({ name: "t", version: "0" })
    registerTaskTools(server, { ledger })
    const [ct, st] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "c", version: "0" })
    await Promise.all([server.connect(st), client.connect(ct)])
    const update = async (hold: unknown) =>
      client.callTool({ name: "task_update", arguments: { taskId: t.taskId, rev: t.rev, hold } }).then(
        r => ({ rejected: r.isError === true }),
        () => ({ rejected: true }),
      )
    expect(await update({ kind: "nope", reason: "r" })).toEqual({ rejected: true })
    expect(await update({ kind: "external", reason: "" })).toEqual({ rejected: true })
    expect(ledger.get(t.taskId, OPERATOR)?.hold).toBeUndefined()
    expect(await update({ kind: "external", reason: "vendor" })).toEqual({ rejected: false })
    expect(ledger.get(t.taskId, OPERATOR)?.hold).toMatchObject({ kind: "external", reason: "vendor" })
  })
})
