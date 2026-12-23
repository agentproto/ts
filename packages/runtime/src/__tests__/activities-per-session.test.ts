/**
 * The activity projector re-projected EVERY session on every session event:
 * one full registry `list()` (every row stamped) per message, turn or status
 * event, about 4 s of synchronous work in 78 s on a live daemon with 2 800
 * rows (CPU profile, 2026-12-23). An event can only move the rows it names,
 * so with a registry `get()` the projector re-projects those rows alone, and
 * announces exactly what the full pass announced.
 */

import { describe, expect, it } from "vitest"
import { createSessionEventBus, type ActivityChangedEvent, type SessionEvent } from "../sessions/event-bus.js"
import { createActivityProjector, type ActivityProjectorSession } from "../orchestration/activities.js"
import type { ActivityTaskSlice } from "../orchestration/activity-projection.js"

const T0 = "2026-07-22T10:00:00.000Z"

const agentSession = (id: string, over: Partial<ActivityProjectorSession> = {}): ActivityProjectorSession => ({
  id,
  kind: "agent-cli",
  status: "running",
  startedAt: T0,
  ...over,
})

const turnEnd = (sessionId: string): SessionEvent => ({ type: "session:turn-end", sessionId, awaitingInput: false, ts: T0 })
const exited = (sessionId: string): SessionEvent => ({ type: "session:exited", sessionId, status: "exited", ts: T0 })

function harness(opts: { withGet: boolean; sessions: ActivityProjectorSession[]; tasks?: ActivityTaskSlice[] }) {
  const bus = createSessionEventBus()
  const state = { sessions: opts.sessions, tasks: opts.tasks ?? [] }
  const calls = { list: 0, get: 0 }
  const seen: ActivityChangedEvent[] = []
  bus.on("activity:changed", ev => seen.push(ev))
  const registry = {
    list: () => (calls.list++, state.sessions.filter(s => !s.archived)),
    ...(opts.withGet ? { get: (id: string) => (calls.get++, state.sessions.find(s => s.id === id)) } : {}),
  }
  const projector = createActivityProjector({
    registry,
    sessionEvents: bus,
    supervisor: { list: () => [] },
    taskLedger: { snapshot: () => state.tasks },
  })
  calls.list = 0
  calls.get = 0
  return { bus, state, seen, calls, projector }
}

/** Replace one session row (the fakes read `state.sessions` live). */
function setRow(state: { sessions: ActivityProjectorSession[] }, row: ActivityProjectorSession): void {
  state.sessions = state.sessions.map(s => (s.id === row.id ? row : s))
}

describe("activity projector: an event re-projects only the sessions it names", () => {
  it("does not run the registry list() for a session event when get() is there", () => {
    const sessions = Array.from({ length: 50 }, (_, i) => agentSession(`sess_${i}`))
    const { bus, calls } = harness({ withGet: true, sessions })
    for (const s of sessions) bus.emit(turnEnd(s.id))
    // Old code: one full list() per event, 50 here.
    expect(calls.list).toBe(0)
    expect(calls.get).toBe(50)
  })

  it("announces the same changes as the full pass, event for event", () => {
    const run = (withGet: boolean): string[] => {
      const h = harness({ withGet, sessions: [agentSession("sess_a"), agentSession("sess_b")] })
      const log = (): string[] => h.seen.splice(0).map(ev => `${ev.activity.id}=${ev.activity.state}`)
      const out: string[] = []
      setRow(h.state, agentSession("sess_a", { busy: true }))
      h.bus.emit(turnEnd("sess_a"))
      out.push(...log(), "|")
      setRow(h.state, agentSession("sess_a", { busy: false, turnsCompleted: 1 }))
      setRow(h.state, agentSession("sess_b", { awaitingPermission: true }))
      h.bus.emit(turnEnd("sess_a"))
      h.bus.emit(turnEnd("sess_b"))
      out.push(...log(), "|")
      setRow(h.state, agentSession("sess_b", { status: "exited", turnsCompleted: 2 }))
      h.bus.emit(exited("sess_b"))
      out.push(...log())
      return out
    }
    const full = run(false)
    expect(full).toContain("turn:sess_a:1=active")
    expect(full).toContain("turn:sess_b:2=done")
    expect(run(true)).toEqual(full)
  })

  it("re-projects every session an event names, a successor included", () => {
    const { bus, state, seen } = harness({ withGet: true, sessions: [agentSession("sess_old"), agentSession("sess_new")] })
    setRow(state, agentSession("sess_new", { busy: true }))
    bus.emit({
      type: "session:lineage-handover",
      sessionId: "sess_old",
      successorSessionId: "sess_new",
      adopted: [],
      skipped: [],
      reason: "test",
      actor: "operator",
      ts: T0,
    })
    expect(seen.map(ev => ev.activity.id)).toEqual(["turn:sess_new:1"])
  })

  it("re-projects sessions named under other fields: a retry's migratedTo, a handover's children", () => {
    const { bus, state, seen } = harness({
      withGet: true,
      sessions: [agentSession("sess_a"), agentSession("sess_box"), agentSession("sess_child")],
    })
    setRow(state, agentSession("sess_box", { busy: true }))
    setRow(state, agentSession("sess_child", { busy: true }))
    bus.emit({
      type: "session:turn-retry",
      sessionId: "sess_a",
      phase: "migrated",
      errorClass: "box-gone",
      attempt: 1,
      maxRetries: 3,
      maxMigrations: 1,
      migratedTo: "sess_box",
      ts: T0,
    })
    bus.emit({
      type: "session:lineage-handover",
      sessionId: "sess_a",
      successorSessionId: "sess_box",
      adopted: ["sess_child"],
      skipped: [],
      reason: "test",
      actor: "operator",
      ts: T0,
    })
    expect(seen.map(ev => ev.activity.id)).toEqual(["turn:sess_box:1", "turn:sess_child:1"])
  })

  it("drops an archived row's records, so it announces again once it comes back", () => {
    const { bus, state, seen } = harness({ withGet: true, sessions: [agentSession("sess_a", { busy: true })] })
    setRow(state, agentSession("sess_a", { busy: true, archived: true }))
    bus.emit(turnEnd("sess_a"))
    expect(seen).toEqual([])
    setRow(state, agentSession("sess_a", { busy: true }))
    bus.emit(turnEnd("sess_a"))
    expect(seen.map(ev => ev.activity.id)).toEqual(["turn:sess_a:1"])
  })

  it("keeps the full pass for task:changed, which can move any row's task join", () => {
    const { bus, calls } = harness({ withGet: true, sessions: [agentSession("sess_a")] })
    bus.emit({ type: "task:changed", taskId: "t1", boardId: "b", change: "claimed", status: "in_progress", rev: 1, ts: T0 })
    expect(calls.list).toBe(1)
  })
})
