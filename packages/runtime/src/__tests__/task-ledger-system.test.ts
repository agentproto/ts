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

import { createSessionEventBus, type SessionEvent, type TaskChangedEvent } from "../sessions/event-bus.js"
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
  return r.task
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

  it("refuses a stale rev, a human owner, a hold and a missing link, writing nothing", () => {
    const { ledger, seen } = harness()
    const a = mk(ledger)
    ledger.update({ taskId: a.taskId, rev: a.rev, title: "edited" }, OPERATOR)
    expect(ledger.applySystem(a.taskId, { status: "done" }, { rev: a.rev, evidence: EVIDENCE })).toMatchObject({ ok: false, stale: true, reason: "rev" })

    const h = mk(ledger)
    const rev = h.rev
    ledger.update({ taskId: h.taskId, rev, owner: "human" }, OPERATOR)
    expect(ledger.applySystem(h.taskId, { status: "done" }, { rev: rev + 1, evidence: EVIDENCE })).toMatchObject({ stale: true, reason: "human-owner" })

    const k = mk(ledger)
    ledger.update({ taskId: k.taskId, rev: k.rev, hold: { kind: "needs-input", reason: "asks" } }, OPERATOR)
    expect(ledger.applySystem(k.taskId, { status: "done" }, { rev: k.rev + 1, evidence: EVIDENCE })).toMatchObject({ stale: true, reason: "hold" })

    const l = mk(ledger, { title: "l", blockedBy: ["x"] })
    expect(ledger.applySystem(l.taskId, { status: "done" }, { rev: l.rev, evidence: EVIDENCE, expect: { blockedBy: "y" } })).toMatchObject({ stale: true, reason: "link-missing" })
    expect(ledger.applySystem("nope", { status: "done" }, { rev: 0, evidence: EVIDENCE })).toMatchObject({ stale: true, reason: "not-found" })

    for (const id of [a.taskId, h.taskId, k.taskId, l.taskId]) {
      expect(ledger.get(id, OPERATOR)?.status).toBe("pending")
    }
    expect(seen.filter(e => e.actor === "system")).toHaveLength(0)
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
    bus.emit({ type: "session:exited", sessionId: "exec", reason: "exit", ts: "2026-01-01T00:00:00.000Z" } as SessionEvent)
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
