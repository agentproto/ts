import { describe, expect, it, vi } from "vitest"

import { createSessionEventBus, type TaskBurstEndedEvent, type TaskBurstEvent } from "../../sessions/event-bus.js"
import { createTaskLedger, type TaskCaller } from "../task-ledger.js"
import { createTaskBurstMonitor } from "../task-burst-monitor.js"
import {
  createTaskBurstDetector,
  resolveTaskBurstConfig,
  type TaskBurstDecision,
  type TaskCreationRecord,
} from "../task-burst.js"

const MIN = 60_000
const CFG = resolveTaskBurstConfig({ boardRate: 20, globalRate: 50, creatorRate: 20 })

const rec = (ts: number, over: Partial<TaskCreationRecord> = {}): TaskCreationRecord => ({
  ts,
  boardId: "ws:x",
  creator: "sess_a",
  title: `t${ts}`,
  byOperator: false,
  newBoard: false,
  ...over,
})

/** Feed `n` creations spread evenly over `spanMs` starting at `from`. */
function feed(
  d: ReturnType<typeof createTaskBurstDetector>,
  n: number,
  spanMs: number,
  from = 0,
  over: Partial<TaskCreationRecord> = {},
): TaskBurstDecision[] {
  const out: TaskBurstDecision[] = []
  for (let i = 0; i < n; i++) out.push(...d.observe(rec(from + Math.floor((i * spanMs) / n), over)))
  return out
}

const bursts = (ds: TaskBurstDecision[], reason?: string) =>
  ds.filter(d => d.kind === "burst" && (reason === undefined || d.reason === reason))

describe("task burst detector", () => {
  it("25 creations in 1 minute raise exactly one board-rate burst", () => {
    const d = createTaskBurstDetector(CFG)
    const out = feed(d, 25, MIN)
    expect(bursts(out, "board-rate")).toHaveLength(1)
    expect(bursts(out, "creator-rate")).toHaveLength(1)
    expect(bursts(out, "global-rate")).toHaveLength(0)
    const b = bursts(out, "board-rate")[0]!
    expect(b.boardId).toBe("ws:x")
    expect(b.count).toBe(21)
    expect(b.windowMs).toBe(5 * MIN)
    expect(b.creators).toEqual(["sess_a"])
    expect(b.sampleTitles).toHaveLength(5)
  })

  it("25 creations in one hour raise nothing", () => {
    const d = createTaskBurstDetector(CFG)
    expect(feed(d, 25, 60 * MIN)).toEqual([])
  })

  it("the first task on a board raises new-board, the second does not", () => {
    const d = createTaskBurstDetector(CFG)
    const first = d.observe(rec(0, { newBoard: true, boardId: "ws:x" }))
    expect(first.map(x => [x.kind, x.reason, x.boardId])).toEqual([["burst", "new-board", "ws:x"]])
    expect(d.observe(rec(1000))).toEqual([])
  })

  it("new-board fires even for the operator", () => {
    const d = createTaskBurstDetector(CFG)
    const out = d.observe(rec(0, { newBoard: true, byOperator: true, creator: "operator" }))
    expect(bursts(out, "new-board")).toHaveLength(1)
  })

  it("30 operator creations on a known board raise nothing", () => {
    const d = createTaskBurstDetector(CFG)
    expect(feed(d, 30, MIN, 0, { byOperator: true, creator: "operator" })).toEqual([])
  })

  it("global-rate counts every creator, operator included", () => {
    const d = createTaskBurstDetector(CFG)
    const out: TaskBurstDecision[] = []
    for (let i = 0; i < 60; i++) {
      out.push(...d.observe(rec(i * 1000, { byOperator: true, creator: "operator", boardId: `ws:b${i % 6}` })))
    }
    expect(bursts(out).map(x => x.reason)).toEqual(["global-rate"])
    expect(bursts(out)[0]!.boardId).toBeNull()
  })

  it("creator-rate follows one creator across boards", () => {
    const d = createTaskBurstDetector(CFG)
    const out: TaskBurstDecision[] = []
    for (let i = 0; i < 25; i++) out.push(...d.observe(rec(i * 1000, { boardId: `ws:b${i}` })))
    expect(bursts(out).map(x => x.reason)).toEqual(["creator-rate"])
  })

  it("hysteresis: no second alert until the rate fell below half, and one ended", () => {
    const d = createTaskBurstDetector(CFG)
    let out = feed(d, 25, MIN)
    expect(bursts(out, "board-rate")).toHaveLength(1)
    // Still hot: more creations a little later do not alert again.
    out = feed(d, 10, MIN, 2 * MIN)
    expect(out.filter(x => x.reason === "board-rate")).toEqual([])
    // Window passes; the rate drops (< 10): ended, once.
    const ended = d.check(10 * MIN)
    expect(ended.filter(x => x.kind === "ended" && x.reason === "board-rate")).toHaveLength(1)
    expect(d.check(11 * MIN)).toEqual([])
    expect(d.hasActive()).toBe(false)
    // A new wave alerts again.
    const again = feed(d, 25, MIN, 20 * MIN)
    expect(bursts(again, "board-rate")).toHaveLength(1)
  })

  it("a rate that dips but stays above half does not re-arm", () => {
    const d = createTaskBurstDetector(CFG)
    feed(d, 25, 4 * MIN)
    // At 6.5 min the first ten records left the 5-min window; 15 remain (>= 10).
    expect(d.check(6 * MIN + 30_000).filter(x => x.kind === "ended")).toEqual([])
    expect(d.hasActive()).toBe(true)
  })

  it("is inert when disabled", () => {
    const d = createTaskBurstDetector({ ...CFG, enabled: false })
    expect(feed(d, 60, MIN)).toEqual([])
  })

  it("resolveTaskBurstConfig ignores junk", () => {
    expect(resolveTaskBurstConfig({ boardRate: -3, windowMs: "x", enabled: false })).toEqual({
      ...resolveTaskBurstConfig(undefined),
      enabled: false,
    })
  })
})

describe("task burst monitor + ledger", () => {
  function setup() {
    const bus = createSessionEventBus()
    const events: Array<TaskBurstEvent | TaskBurstEndedEvent> = []
    bus.on("task:burst", ev => events.push(ev))
    bus.on("task:burst-ended", ev => events.push(ev))
    let clock = 1_000_000
    const monitor = createTaskBurstMonitor({
      sessionEvents: bus,
      config: { boardRate: 20, globalRate: 50, creatorRate: 20 },
      nowMs: () => clock,
      checkEveryMs: 1_000_000,
    })
    const ledger = createTaskLedger({
      registry: { get: () => ({ status: "running", workspaceSlug: "w" }) },
      sessionEvents: bus,
      supervisor: { attach: () => { throw new Error("unused") }, getStatus: () => undefined, onSettle: () => () => {} },
      gateRunner: async () => ({ passed: false, error: "unused" }),
      burst: monitor,
    })
    return { ledger, events, tick: (ms: number) => { clock += ms } }
  }
  const operator: TaskCaller = { kind: "operator" }
  const sess: TaskCaller = { kind: "session", sessionId: "sess_a" }

  it("emits new-board once for the first task on a board, never blocks creates", () => {
    const { ledger, events } = setup()
    expect(ledger.create({ title: "one", boardId: "ws:fresh" }, operator).ok).toBe(true)
    expect(ledger.create({ title: "two", boardId: "ws:fresh" }, operator).ok).toBe(true)
    expect(events.map(e => [e.type, e.reason, e.boardId])).toEqual([["task:burst", "new-board", "ws:fresh"]])
  })

  it("30 operator creations on a known board raise nothing beyond new-board", () => {
    const { ledger, events, tick } = setup()
    for (let i = 0; i < 30; i++) {
      ledger.create({ title: `t${i}`, boardId: "ws:plan" }, operator)
      tick(1000)
    }
    expect(events.map(e => e.reason)).toEqual(["new-board"])
  })

  it("a leaking session raises one board-rate burst; the event carries the shape", () => {
    const { ledger, events, tick } = setup()
    for (let i = 0; i < 25; i++) {
      ledger.create({ title: `leak ${i}` }, sess)
      tick(1000)
    }
    const burst = events.filter((e): e is TaskBurstEvent => e.type === "task:burst" && e.reason === "board-rate")
    expect(burst).toHaveLength(1)
    expect(burst[0]).toMatchObject({ creators: ["sess_a"], windowMs: 5 * MIN })
    expect(burst[0]!.sampleTitles.length).toBeLessThanOrEqual(5)
  })
})

describe("task burst monitor dispose", () => {
  it("clears the check timer and ignores later creates", () => {
    vi.useFakeTimers()
    try {
      const events: string[] = []
      const monitor = createTaskBurstMonitor({
        sessionEvents: { emit: ev => void events.push(ev.type) },
        config: { boardRate: 2, globalRate: 50, creatorRate: 50 },
      })
      const caller: TaskCaller = { kind: "session", sessionId: "s" }
      for (let i = 0; i < 4; i++) monitor.onCreate({ boardId: "b", createdBy: "s", title: "t" }, caller, false)
      expect(events).toEqual(["task:burst"])
      expect(vi.getTimerCount()).toBe(1)
      monitor.dispose()
      expect(vi.getTimerCount()).toBe(0)
      monitor.onCreate({ boardId: "other", createdBy: "s", title: "t" }, caller, true)
      expect(events).toEqual(["task:burst"])
    } finally {
      vi.useRealTimers()
    }
  })

  it("is called when the ledger is disposed", () => {
    const dispose = vi.fn()
    const ledger = createTaskLedger({
      registry: { get: () => undefined },
      sessionEvents: createSessionEventBus(),
      supervisor: { attach: () => { throw new Error("unused") }, getStatus: () => undefined, onSettle: () => () => {} },
      burst: { onCreate: () => {}, dispose },
    })
    ledger.dispose()
    expect(dispose).toHaveBeenCalledTimes(1)
  })
})
