/**
 * Task steward daily sweep: stale and expired work (flag, then cancel), operator
 * holds, finished `tree:*` lineages. Real ledger, simulated clock, no daemon.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionEventBus, type SessionEvent, type TaskDigestEvent } from "../sessions/event-bus.js"
import type { SessionDescriptor } from "../sessions/types.js"
import { createTaskLedger, type TaskCaller, type TaskRecord } from "../orchestration/task-ledger.js"
import { createTaskSteward, type TaskStewardHandle } from "../orchestration/task-steward.js"
import { DEFAULT_TASK_STEWARD_CONFIG, TASK_STEWARD_ACTOR_ID, flaggedMark, type TaskStewardConfig } from "../orchestration/task-steward-rules.js"
import { decideTaskSweep, type SweepSession } from "../orchestration/task-steward-sweep-rules.js"

const OPERATOR: TaskCaller = { kind: "operator" }
const APPLY: TaskStewardConfig = { ...DEFAULT_TASK_STEWARD_CONFIG, mode: "apply" }
const DAY = 86_400_000
const T0 = Date.parse("2026-06-01T00:00:00.000Z")

const dirs: string[] = []
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(T0)
})
afterEach(() => {
  vi.useRealTimers()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const at = (days: number): void => void vi.setSystemTime(T0 + days * DAY)

function harness(config: { current: TaskStewardConfig } = { current: APPLY }) {
  const dir = mkdtempSync(join(tmpdir(), "task-steward-sweep-"))
  dirs.push(dir)
  const journalPath = join(dir, "task-steward.jsonl")
  const bus = createSessionEventBus()
  const sessions: SessionDescriptor[] = []
  const events: SessionEvent[] = []
  bus.onAny(ev => events.push(ev))
  const ledger = createTaskLedger({
    registry: { get: () => undefined },
    sessionEvents: bus,
    supervisor: { attach: () => ({ policyId: "p" }), getStatus: () => undefined, onSettle: () => () => {} },
    gateRunner: async () => ({ passed: false }),
    systemActorId: TASK_STEWARD_ACTOR_ID,
  })
  const make = (): TaskStewardHandle =>
    createTaskSteward({ ledger, events: bus, journalPath, loadConfig: async () => config.current, scanIntervalMs: 0, sessions: { list: () => sessions } })
  const steward = make()
  const journal = (): Array<Record<string, unknown>> => {
    try {
      return readFileSync(journalPath, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>)
    } catch {
      return []
    }
  }
  const digests = (): TaskDigestEvent[] => events.filter((e): e is TaskDigestEvent => e.type === "task:digest")
  return { ledger, sessions, steward, make, journal, events, digests, config }
}
type H = ReturnType<typeof harness>

const mk = (h: H, input: Parameters<H["ledger"]["create"]>[0] = { title: "t" }): string => {
  const r = h.ledger.create(input, OPERATOR)
  if (!r.ok) throw new Error("create failed")
  return r.task.taskId
}
const read = (h: H, id: string): TaskRecord => ({ ...h.ledger.get(id, OPERATOR)! })
/** Touch the task the way a person or an agent would: `updatedAt` moves. */
const write = (h: H, id: string): void => {
  const r = h.ledger.update({ taskId: id, rev: read(h, id).rev, note: `n${Date.now()}` }, OPERATOR)
  if (!r.ok) throw new Error("update failed")
}
const sweep = async (h: H): Promise<void> => {
  await h.steward.sweep()
}
const session = (id: string, over: Partial<SessionDescriptor> = {}): SessionDescriptor =>
  ({ id, kind: "agent-cli", status: "exited", startedAt: new Date(T0 - DAY).toISOString(), ...over }) as SessionDescriptor
const stewardWrites = (h: H) => h.events.filter(e => e.type === "task:changed" && e.actorId === TASK_STEWARD_ACTOR_ID)

describe("stale and expired work: flag, then cancel", () => {
  it("flags a pending task at 15 days, listed in one capped digest", async () => {
    const h = harness()
    const id = mk(h)
    const updatedAt = read(h, id).updatedAt
    at(15)
    await sweep(h)
    const t = read(h, id)
    expect(t.status).toBe("pending")
    expect(flaggedMark(t)).toMatchObject({ reason: "stale", rule: "sweep-stale" })
    expect(t.updatedAt).toBe(updatedAt) // a mark, not a movement of the work
    expect(h.digests()).toHaveLength(1)
    expect(h.digests()[0]).toMatchObject({ boardId: t.boardId, flagged: [{ taskId: id, reason: "stale" }], counts: { closed: 0, flagged: 1, moved: 0 } })
    await sweep(h) // the same flag is not written again
    expect(stewardWrites(h)).toHaveLength(1)
  })

  it("cancels at 22 days when nobody wrote since the flag, never done", async () => {
    const h = harness()
    const id = mk(h)
    at(15)
    await sweep(h)
    at(21)
    await sweep(h)
    expect(read(h, id).status).toBe("pending")
    at(22)
    await sweep(h)
    expect(read(h, id)).toMatchObject({ status: "cancelled", closedReason: "stale" })
  })

  it("a write at 18 days clears the flag and resets the countdown", async () => {
    const h = harness()
    const id = mk(h)
    at(15)
    await sweep(h)
    at(18)
    write(h, id)
    at(19)
    await sweep(h)
    expect(flaggedMark(read(h, id))).toBeUndefined()
    at(22)
    await sweep(h)
    expect(read(h, id).status).toBe("pending")
    at(26)
    await sweep(h)
    expect(read(h, id).status).toBe("pending")
    at(33) // 15 days after the write
    await sweep(h)
    expect(flaggedMark(read(h, id))).toMatchObject({ reason: "stale" })
    at(40)
    await sweep(h)
    expect(read(h, id)).toMatchObject({ status: "cancelled", closedReason: "stale" })
  })

  it("an expired task follows the same two steps with reason expired", async () => {
    const h = harness()
    const id = mk(h, { title: "t", expiresAt: new Date(T0 + DAY).toISOString() })
    at(2)
    await sweep(h)
    expect(flaggedMark(read(h, id))).toMatchObject({ reason: "expired", rule: "sweep-expired" })
    at(9)
    await sweep(h)
    expect(read(h, id)).toMatchObject({ status: "cancelled", closedReason: "expired" })
  })

  it("a stale flag on a task that then expires is cancelled as expired", async () => {
    const h = harness()
    const id = mk(h, { title: "t", expiresAt: new Date(T0 + 16 * DAY).toISOString() })
    at(15)
    await sweep(h)
    expect(flaggedMark(read(h, id))).toMatchObject({ reason: "stale" })
    at(22)
    await sweep(h)
    expect(read(h, id)).toMatchObject({ status: "cancelled", closedReason: "expired" })
  })

  it("a stale task with an open PR is flagged, never cancelled", async () => {
    const h = harness()
    const id = mk(h)
    h.ledger.linkPr({ url: "https://example.test/o/r/pull/7", number: 7, text: `Closes ${id}` })
    at(15)
    await sweep(h)
    at(60)
    await sweep(h)
    expect(read(h, id).status).toBe("pending")
    expect(flaggedMark(read(h, id))).toMatchObject({ reason: "stale" })
  })

  it("a lineage flag is cleared by a write, and the task is then swept like any other", async () => {
    const h = harness({ current: { ...APPLY, orphanBoard: "ws:orphans" } })
    const id = mk(h, { title: "pr", boardId: "tree:root1" })
    h.ledger.linkPr({ url: "https://example.test/o/r/pull/9", number: 9, text: `Closes ${id}` })
    h.sessions.push(session("root1", { endedReason: "operator-completed", endedAt: new Date(T0).toISOString() }))
    at(5)
    await sweep(h)
    expect(read(h, id)).toMatchObject({ boardId: "ws:orphans" })
    at(6)
    write(h, id)
    at(7)
    await sweep(h)
    expect(flaggedMark(read(h, id))).toBeUndefined()
    at(21)
    await sweep(h)
    expect(flaggedMark(read(h, id))).toMatchObject({ reason: "stale" })
  })

  it("an untouched lineage flag is superseded by stale, then the task is cancelled, with no write", async () => {
    const h = harness()
    const id = mk(h, { title: "t", boardId: "tree:root1" })
    h.ledger.linkPr({ url: "https://example.test/o/r/pull/5", number: 5, text: `Closes ${id}` })
    h.ledger.settlePr("https://example.test/o/r/pull/5", "closed")
    h.sessions.push(session("root1", { endedReason: "operator-completed", endedAt: new Date(T0).toISOString() }))
    at(5)
    await sweep(h)
    expect(flaggedMark(read(h, id))).toMatchObject({ reason: "lineage-ended" })
    at(16)
    await sweep(h)
    expect(flaggedMark(read(h, id))).toMatchObject({ reason: "stale", rule: "sweep-stale" })
    at(18) // the lineage rule does not rewrite the running countdown
    await sweep(h)
    expect(flaggedMark(read(h, id))).toMatchObject({ reason: "stale" })
    at(24)
    await sweep(h)
    expect(read(h, id)).toMatchObject({ status: "cancelled", closedReason: "stale" })
  })

  it("a stale to expired cancel is journaled under the expired rule", async () => {
    const h = harness()
    const id = mk(h, { title: "t", expiresAt: new Date(T0 + 16 * DAY).toISOString() })
    at(15)
    await sweep(h)
    at(22)
    await sweep(h)
    expect(read(h, id).closedReason).toBe("expired")
    expect(h.journal().find(l => l.effect === "cancel")).toMatchObject({ rule: "sweep-expired", taskId: id })
  })

  it("a fresh task is left alone", async () => {
    const h = harness()
    const id = mk(h)
    at(13)
    await sweep(h)
    expect(flaggedMark(read(h, id))).toBeUndefined()
    expect(h.journal()).toHaveLength(0)
  })

  it("an operator-held in_progress task is flagged and never released or closed", async () => {
    const h = harness()
    const id = mk(h, { title: "t", owner: "operator" })
    const r = h.ledger.update({ taskId: id, rev: read(h, id).rev, status: "in_progress" }, OPERATOR)
    expect(r.ok).toBe(true)
    at(15)
    await sweep(h)
    expect(read(h, id)).toMatchObject({ status: "in_progress", owner: "operator" })
    expect(flaggedMark(read(h, id))).toMatchObject({ reason: "operator-held", rule: "sweep-operator" })
    at(60)
    await sweep(h)
    expect(read(h, id)).toMatchObject({ status: "in_progress", owner: "operator" })
  })

  it("a human-owned task is only noticed: journaled, never written", async () => {
    const h = harness()
    const id = mk(h, { title: "t", owner: "human" })
    const rev = read(h, id).rev
    at(15)
    await sweep(h)
    at(40)
    await sweep(h)
    expect(read(h, id)).toMatchObject({ status: "pending", rev })
    expect(stewardWrites(h)).toHaveLength(0)
    expect(h.journal().map(l => l.effect)).toContain("notice")
    expect(h.digests()[0]?.flagged[0]).toMatchObject({ taskId: id, reason: "stale" })
  })

  it("never touches a board in excludeBoards, a hold, or a live owner", async () => {
    const h = harness({ current: { ...APPLY, excludeBoards: ["ws:kept"] } })
    const excluded = mk(h, { title: "a", boardId: "ws:kept" })
    const held = mk(h, { title: "b" })
    expect(h.ledger.update({ taskId: held, rev: read(h, held).rev, hold: { kind: "external", reason: "waiting" } }, OPERATOR).ok).toBe(true)
    at(40)
    await sweep(h)
    expect(read(h, excluded).status).toBe("pending")
    expect(read(h, held).status).toBe("pending")
    expect(flaggedMark(read(h, excluded))).toBeUndefined()
    expect(stewardWrites(h)).toHaveLength(0)
  })
})

describe("finished tree boards", () => {
  const board = "tree:root1"

  it("does nothing while the root is idle-reaped and resumable, even after the quiet days", async () => {
    const h = harness()
    const id = mk(h, { title: "t", boardId: board })
    h.sessions.push(session("root1", { endedReason: "idle-reaped", resumable: true, endedAt: new Date(T0).toISOString() }))
    at(1)
    await sweep(h)
    at(10)
    await sweep(h)
    expect(read(h, id).status).toBe("pending")
  })

  it("does nothing for a lineage finished for less than treeQuietDays", async () => {
    const h = harness()
    const id = mk(h, { title: "t", boardId: board })
    h.sessions.push(session("root1", { endedReason: "operator-completed", endedAt: new Date(T0).toISOString(), archived: true }))
    at(1)
    await sweep(h)
    expect(read(h, id).status).toBe("pending")
  })

  it("cancels the open tasks 4 days after the whole lineage finished", async () => {
    const h = harness()
    const id = mk(h, { title: "t", boardId: board })
    h.sessions.push(
      session("root1", { endedReason: "operator-completed", endedAt: new Date(T0).toISOString() }),
      session("kid", { parentSessionId: "root1", endedReason: "operator-completed", resumable: false, endedAt: new Date(T0).toISOString() }),
    )
    at(4)
    await sweep(h)
    expect(read(h, id)).toMatchObject({ status: "cancelled", closedReason: "lineage-ended" })
  })

  it("moves the tasks to the board of a live successor", async () => {
    const h = harness()
    const id = mk(h, { title: "t", boardId: board })
    h.sessions.push(
      session("root1", { endedReason: "restarted", endedAt: new Date(T0).toISOString(), continuedTo: "root2" }),
      session("root2", { status: "running" }),
    )
    at(1)
    await sweep(h)
    expect(read(h, id)).toMatchObject({ status: "pending", boardId: "tree:root2" })
  })

  it("hands the tasks over to a successor declared only with succeededBy or succeeds", async () => {
    for (const declared of [{ succeededBy: "root2" }, {}]) {
      const h = harness()
      const id = mk(h, { title: "t", boardId: board })
      h.sessions.push(
        session("root1", { endedReason: "operator-completed", endedAt: new Date(T0).toISOString(), ...declared }),
        session("root2", { status: "running", ...("succeededBy" in declared ? {} : { succeeds: "root1" }) }),
      )
      at(10)
      await sweep(h)
      expect(read(h, id)).toMatchObject({ status: "pending", boardId: "tree:root2" })
    }
  })

  it("never closes a lineage with a live descendant or a keepAlive root", async () => {
    const h = harness()
    const a = mk(h, { title: "a", boardId: board })
    h.sessions.push(session("root1", { endedReason: "operator-completed", endedAt: new Date(T0).toISOString() }), session("kid", { parentSessionId: "root1", status: "running" }))
    at(30)
    await sweep(h)
    expect(read(h, a).status).toBe("pending")
    h.sessions.splice(0, h.sessions.length, session("root1", { keepAlive: true, endedAt: new Date(T0).toISOString() }))
    await sweep(h)
    expect(read(h, a).status).toBe("pending")
  })

  it("flags, never cancels, a task with an open PR, a hold or a human owner", async () => {
    const h = harness()
    const withPr = mk(h, { title: "pr", boardId: board })
    h.ledger.linkPr({ url: "https://example.test/o/r/pull/9", number: 9, text: `Closes ${withPr}` })
    const held = mk(h, { title: "hold", boardId: board })
    expect(h.ledger.update({ taskId: held, rev: read(h, held).rev, hold: { kind: "needs-input", reason: "q" } }, OPERATOR).ok).toBe(true)
    const human = mk(h, { title: "human", boardId: board, owner: "human" })
    h.sessions.push(session("root1", { endedReason: "operator-completed", endedAt: new Date(T0).toISOString() }))
    at(5)
    await sweep(h)
    expect(read(h, withPr)).toMatchObject({ status: "pending", boardId: board })
    expect(flaggedMark(read(h, withPr))).toMatchObject({ reason: "lineage-ended", rule: "sweep-lineage" })
    expect(read(h, held).status).toBe("pending")
    expect(read(h, human).status).toBe("pending")
    expect(h.journal().filter(l => l.taskId === held || l.taskId === human).map(l => l.effect)).toEqual(["notice", "notice"])
  })

  it("moves a task it cannot cancel to orphanBoard, flagged, when one is configured", async () => {
    const h = harness({ current: { ...APPLY, orphanBoard: "ws:orphans" } })
    const withPr = mk(h, { title: "pr", boardId: board })
    h.ledger.linkPr({ url: "https://example.test/o/r/pull/9", number: 9, text: `Closes ${withPr}` })
    h.sessions.push(session("root1", { endedReason: "operator-completed", endedAt: new Date(T0).toISOString() }))
    at(5)
    await sweep(h)
    const t = read(h, withPr)
    expect(t).toMatchObject({ status: "pending", boardId: "ws:orphans" })
    expect(flaggedMark(t)).toMatchObject({ reason: "lineage-ended" })
  })

  it("leaves tree boards alone when no session registry is wired", () => {
    const task = { taskId: "t1", boardId: board, title: "t", status: "pending", createdBy: "operator", createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), rev: 1 } as TaskRecord
    const none = decideTaskSweep({ tasks: [task], sessions: [], config: APPLY, now: T0 + 5 * DAY, lineageKnown: false })
    expect(none).toEqual([])
    expect(decideTaskSweep({ tasks: [task], sessions: [], config: APPLY, now: T0 + 5 * DAY })).toMatchObject([{ type: "cancel", closedReason: "lineage-ended" }])
  })

  it("an awaiting_approval task is noticed, never cancelled", () => {
    const task = { taskId: "t1", boardId: board, title: "t", status: "awaiting_approval", createdBy: "operator", createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString(), rev: 1 } as TaskRecord
    const gone: SweepSession[] = [{ id: "root1", status: "exited", startedAt: new Date(T0 - DAY).toISOString(), endedAt: new Date(T0).toISOString(), retired: true }]
    expect(decideTaskSweep({ tasks: [task], sessions: gone, config: APPLY, now: T0 + 5 * DAY })).toMatchObject([{ type: "notice", reason: "lineage-ended" }])
  })
})

describe("modes, restarts, idle wake", () => {
  it("dry-run writes nothing and journals what it would do", async () => {
    const h = harness({ current: { ...APPLY, mode: "dry-run" } })
    const id = mk(h)
    const before = read(h, id)
    at(40)
    await sweep(h)
    expect(read(h, id)).toEqual(before)
    expect(stewardWrites(h)).toHaveLength(0)
    expect(h.digests()).toHaveLength(0)
    expect(h.journal()).toMatchObject([{ outcome: "dry-run", rule: "sweep-stale", effect: "flag", taskId: id }])
  })

  it("mode off does nothing", async () => {
    const h = harness({ current: { ...APPLY, mode: "off" } })
    const id = mk(h)
    at(40)
    await sweep(h)
    expect(flaggedMark(read(h, id))).toBeUndefined()
    expect(h.journal()).toHaveLength(0)
  })

  it("replaying the sweep the same day after a restart writes nothing twice", async () => {
    const h = harness()
    mk(h, { title: "h", owner: "human" })
    const id = mk(h)
    at(15)
    await sweep(h)
    const lines = h.journal().length
    const writes = stewardWrites(h).length
    const again = h.make() // a restart: new steward over the same journal and key index
    await again.sweep()
    expect(h.journal()).toHaveLength(lines)
    expect(stewardWrites(h)).toHaveLength(writes)
    expect(flaggedMark(read(h, id))).toMatchObject({ reason: "stale" })
    again.dispose()
  })

  it("a sweep flag does not move updatedAt, so the idle wake is not re-armed", async () => {
    const h = harness()
    const id = mk(h, { title: "t", owner: "operator" })
    h.ledger.update({ taskId: id, rev: read(h, id).rev, status: "in_progress" }, OPERATOR)
    const stamp = read(h, id).updatedAt
    at(15)
    await sweep(h)
    expect(flaggedMark(read(h, id))).toBeDefined()
    expect(read(h, id).updatedAt).toBe(stamp)
  })

  it("a stale write is journaled stale and not retried", async () => {
    const h = harness()
    const id = mk(h)
    at(15)
    const effects = h.steward.decide({ kind: "scan" }, APPLY) // decided over the current rev
    expect(effects).toEqual([])
    const sweepEffects = decideTaskSweep({ tasks: h.ledger.snapshot().map(t => ({ ...t })), sessions: [], config: APPLY, now: Date.now() })
    write(h, id) // the task moves between the decision and the write
    h.steward.apply(sweepEffects, APPLY)
    expect(h.journal()).toMatchObject([{ outcome: "stale", rule: "sweep-stale" }])
    expect(flaggedMark(read(h, id))).toBeUndefined()
  })
})
