/**
 * Task links: a spawned session recorded (and claimed) on its task, PRs
 * recorded on tasks with the reason they were linked, and the PR sweep that
 * follows tasks and settles PRs per task.
 */

import { afterEach, describe, expect, it, vi } from "vitest"

import { createSessionEventBus, type PrSettledEvent } from "../sessions/event-bus.js"
import { createTaskLedger, type TaskCaller, type TaskRecord } from "../orchestration/task-ledger.js"
import {
  PR_TEXT_MAX_ATTEMPTS,
  PR_TEXT_READ_TIMEOUT_MS,
  createPrTextLinker,
  linkSpawnedTask,
  mergePrLink,
  taskBoardPin,
  taskRefsInText,
} from "../orchestration/task-links.js"
import {
  PR_SETTLE_SWEEP_INTERVAL_MS,
  createActivityProjector,
  type ActivityProjectorSession,
  type PrStateResolver,
} from "../orchestration/activities.js"

const OPERATOR: TaskCaller = { kind: "operator" }
const T0 = "2026-12-01T10:00:00.000Z"

function harness() {
  const bus = createSessionEventBus()
  const sessions = new Map<string, { meta?: Record<string, string>; parentSessionId?: string }>()
  const ledger = createTaskLedger({
    registry: { get: id => sessions.get(id) },
    sessionEvents: bus,
    supervisor: { attach: () => ({ policyId: "p" }), getStatus: () => undefined, onSettle: () => () => {} },
    gateRunner: async () => ({ passed: false }),
  })
  const settled: PrSettledEvent[] = []
  bus.on("pr:settled", ev => settled.push(ev))
  return { bus, ledger, sessions, settled }
}

type Harness = ReturnType<typeof harness>

/** A snapshot: the ledger mutates its own records in place. */
function mk(ledger: Harness["ledger"], input: Parameters<Harness["ledger"]["create"]>[0] = { title: "t" }): TaskRecord {
  const r = ledger.create(input, OPERATOR)
  if (!r.ok) throw new Error("create failed")
  return { ...r.task }
}

const read = (ledger: Harness["ledger"], taskId: string): TaskRecord => {
  const t = ledger.get(taskId, OPERATOR)
  if (!t) throw new Error("missing task")
  return { ...t }
}

const readTaskPrs = (ledger: Harness["ledger"], taskId: string) => read(ledger, taskId).prs

const PR = { url: "https://github.com/o/r/pull/7", number: 7 }

describe("linkSession", () => {
  it("claims an unowned pending task and records the session; the PR is linked by spawn", () => {
    const { ledger, sessions } = harness()
    const t = mk(ledger)
    sessions.set("sess_a", { meta: { taskId: t.taskId } })
    expect(ledger.linkSession(t.taskId, "sess_a")).toEqual({ linked: true, taskClaim: "claimed" })
    const after = read(ledger, t.taskId)
    expect(after).toMatchObject({ owner: "sess_a", status: "in_progress", sessions: ["sess_a"] })

    expect(ledger.linkPr({ ...PR, sessionId: "sess_a" })).toEqual([t.taskId])
    expect(read(ledger, t.taskId).prs).toEqual([{ ...PR, linkedBy: "spawn" }])
  })

  it("two concurrent spawns on one task: one owner, one linked-only", () => {
    const { ledger } = harness()
    const t = mk(ledger)
    const a = ledger.linkSession(t.taskId, "sess_a")
    const b = ledger.linkSession(t.taskId, "sess_b")
    expect(a).toMatchObject({ linked: true, taskClaim: "claimed" })
    expect(b).toMatchObject({ linked: true, taskClaim: "linked-only", reason: "owned-by-sess_a" })
    expect(read(ledger, t.taskId)).toMatchObject({ owner: "sess_a", sessions: ["sess_a", "sess_b"] })
  })

  it("does not claim a human-owned task", () => {
    const { ledger } = harness()
    const t = mk(ledger, { title: "t", owner: "human" })
    expect(ledger.linkSession(t.taskId, "sess_a")).toMatchObject({ linked: true, taskClaim: "linked-only", reason: "human-owner" })
    expect(read(ledger, t.taskId)).toMatchObject({ owner: "human", status: "pending" })
  })

  it("does not claim a held task", () => {
    const { ledger } = harness()
    const t = mk(ledger)
    expect(ledger.update({ taskId: t.taskId, rev: t.rev, hold: { kind: "needs-input", reason: "waiting for an answer" } }, OPERATOR).ok).toBe(true)
    expect(ledger.linkSession(t.taskId, "sess_a")).toMatchObject({ taskClaim: "linked-only", reason: "hold" })
    expect(read(ledger, t.taskId).owner).toBeUndefined()
  })

  it("does not claim a task awaiting approval", () => {
    const { ledger } = harness()
    const t = mk(ledger)
    ledger.linkSession(t.taskId, "sess_a")
    expect(ledger.linkApproval(t.taskId, "appr_1", { kind: "session", sessionId: "sess_a" }).ok).toBe(true)
    expect(ledger.linkSession(t.taskId, "sess_b")).toMatchObject({ taskClaim: "linked-only", reason: "awaiting-approval" })
    expect(read(ledger, t.taskId)).toMatchObject({ owner: "sess_a", status: "awaiting_approval" })
  })

  it("links nothing for an unknown or closed task", () => {
    const { ledger } = harness()
    expect(ledger.linkSession("task_00000000", "sess_a")).toEqual({ linked: false, reason: "task not found" })
    const t = mk(ledger)
    ledger.update({ taskId: t.taskId, rev: t.rev, status: "cancelled" }, OPERATOR)
    expect(ledger.linkSession(t.taskId, "sess_a")).toMatchObject({ linked: false })
  })

  it("linkSpawnedTask shapes the agent_start answer", () => {
    const { ledger } = harness()
    const t = mk(ledger)
    const spawned = { descriptor: { id: "sess_a" } }
    expect(linkSpawnedTask(ledger, undefined, spawned, undefined)).toEqual({})
    expect(linkSpawnedTask(ledger, t.taskId, { ...spawned, deduped: true }, undefined)).toEqual({ taskClaimReason: "deduped" })
    expect(linkSpawnedTask(ledger, t.taskId, spawned, undefined)).toEqual({ taskClaim: "claimed" })
    expect(linkSpawnedTask(ledger, t.taskId, { descriptor: { id: "sess_b" } }, undefined)).toEqual({
      taskClaim: "linked-only",
      taskClaimReason: "owned-by-sess_a",
    })
    expect(linkSpawnedTask(ledger, "task_00000000", spawned, undefined)).toEqual({ taskClaimReason: "not linked: task not found" })
    expect(linkSpawnedTask(undefined, t.taskId, spawned, undefined)).toEqual({ taskClaimReason: "not linked: no task ledger" })
  })
})

describe("linkPr", () => {
  it("a session that owns the task but was not spawned for it links by claim", () => {
    const { ledger } = harness()
    const t = mk(ledger)
    ledger.claim({ taskId: t.taskId, rev: t.rev }, { kind: "session", sessionId: "sess_a" })
    ledger.linkPr({ ...PR, sessionId: "sess_a" })
    expect(read(ledger, t.taskId).prs?.[0]?.linkedBy).toBe("claim")
  })

  it("a PR that says `Closes task_…` and was opened by another session links by closing-word", () => {
    const { ledger } = harness()
    const t = mk(ledger)
    const id = t.taskId.toUpperCase().replace("TASK_", "task_")
    ledger.linkPr({ ...PR, sessionId: "sess_other", text: `Fix the thing\nCloses ${id}` })
    expect(read(ledger, t.taskId).prs).toEqual([{ ...PR, linkedBy: "closing-word" }])
  })

  it("a plain mention links by mention, and never upgrades or downgrades a stronger link", () => {
    const { ledger, sessions } = harness()
    const t = mk(ledger)
    ledger.linkPr({ ...PR, text: `see ${t.taskId} for context` })
    expect(read(ledger, t.taskId).prs?.[0]?.linkedBy).toBe("mention")
    // a later closing word upgrades it
    ledger.linkPr({ ...PR, text: `Resolves: ${t.taskId}` })
    expect(read(ledger, t.taskId).prs).toEqual([{ ...PR, linkedBy: "closing-word" }])
    // a weaker reason afterwards changes nothing
    sessions.set("sess_a", { meta: { taskId: t.taskId } })
    expect(ledger.linkPr({ ...PR, sessionId: "sess_a", text: t.taskId })).toEqual([])
  })

  it("ignores unknown task ids and closed tasks", () => {
    const { ledger } = harness()
    const t = mk(ledger)
    ledger.update({ taskId: t.taskId, rev: t.rev, status: "cancelled" }, OPERATOR)
    expect(ledger.linkPr({ ...PR, text: `Closes ${t.taskId} and Fixes task_00000000` })).toEqual([])
  })

  it("the PR text linker links the session's tasks at once, then the tasks the PR text names", async () => {
    const { ledger, sessions } = harness()
    const mine = mk(ledger)
    const named = mk(ledger)
    sessions.set("sess_a", { meta: { taskId: mine.taskId } })
    ledger.linkSession(mine.taskId, "sess_a")
    createPrTextLinker(ledger, async () => `Fixes ${named.taskId}`).opened("sess_a", PR)
    expect(read(ledger, mine.taskId).prs?.[0]?.linkedBy).toBe("spawn")
    await new Promise(r => setTimeout(r, 0))
    expect(read(ledger, named.taskId).prs?.[0]?.linkedBy).toBe("closing-word")
  })

  it("a failed text read is retried (with a growing wait) until it succeeds once, then never asked again", async () => {
    const { ledger } = harness()
    const named = mk(ledger)
    const answers: (string | null)[] = [null, null, `Closes ${named.taskId}`]
    const reader = vi.fn(async () => (answers.length > 0 ? answers.shift()! : ""))
    const linker = createPrTextLinker(ledger, reader)
    linker.opened("sess_a", PR)
    await new Promise(r => setTimeout(r, 0))
    expect(reader).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 6; i++) await linker.retryPending()
    expect(reader).toHaveBeenCalledTimes(3)
    expect(readTaskPrs(ledger, named.taskId)).toEqual([{ ...PR, linkedBy: "closing-word" }])
    for (let i = 0; i < 6; i++) await linker.retryPending()
    expect(reader).toHaveBeenCalledTimes(3)
  })

  it("urls that never read are given up after a cap and do not starve a readable one", async () => {
    const { ledger } = harness()
    const named = mk(ledger)
    const calls = new Map<string, number>()
    let late = 0
    const reader = vi.fn(async (url: string) => {
      calls.set(url, (calls.get(url) ?? 0) + 1)
      if (url.endsWith("/pull/99")) return ++late >= 2 ? `Fixes ${named.taskId}` : null
      return null
    })
    const linker = createPrTextLinker(ledger, reader)
    for (let n = 1; n <= 12; n++) linker.opened("sess_a", { url: `https://example.test/pull/${n}`, number: n })
    linker.opened("sess_a", { url: "https://example.test/pull/99", number: 99 })
    await new Promise(r => setTimeout(r, 0))
    for (let i = 0; i < 40; i++) await linker.retryPending(3)
    expect(readTaskPrs(ledger, named.taskId)?.[0]?.linkedBy).toBe("closing-word")
    for (let n = 1; n <= 12; n++) expect(calls.get(`https://example.test/pull/${n}`)).toBe(PR_TEXT_MAX_ATTEMPTS)
    const before = reader.mock.calls.length
    for (let i = 0; i < 40; i++) await linker.retryPending(3)
    expect(reader.mock.calls.length).toBe(before)
  })

  it("a read that hangs counts as a failure after the timeout and does not block the pass", async () => {
    vi.useFakeTimers()
    try {
      const { ledger } = harness()
      const reader = vi.fn(() => new Promise<string | null>(() => {}))
      const linker = createPrTextLinker(ledger, reader)
      linker.opened("sess_a", PR)
      await vi.advanceTimersByTimeAsync(PR_TEXT_READ_TIMEOUT_MS)
      let done = false
      const pass = linker.retryPending().then(() => (done = true))
      await vi.advanceTimersByTimeAsync(PR_TEXT_READ_TIMEOUT_MS)
      await pass
      expect(done).toBe(true)
      expect(reader).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("a spawn names a task on a tree board: authorized as the spawner, board stamped on the child", () => {
    const { ledger, sessions } = harness()
    sessions.set("sess_child", { parentSessionId: "sess_boss" })
    const t = mk(ledger, { title: "t", boardId: "tree:sess_boss" })
    const supervisor = { kind: "session", sessionId: "sess_boss" } as const
    expect(ledger.get(t.taskId, supervisor)?.boardId).toBe("tree:sess_boss")
    // a stranger cannot see it, so nothing is pinned or linked
    expect(taskBoardPin(ledger, t.taskId, "sess_other", undefined)).toEqual({})
    expect(ledger.linkSession(t.taskId, "sess_child", "sess_other")).toEqual({ linked: false, reason: "task not found" })
    // the spawner can: the child gets the board and owns the task
    expect(taskBoardPin(ledger, t.taskId, "sess_boss", undefined)).toEqual({ boardId: "tree:sess_boss" })
    expect(taskBoardPin(ledger, t.taskId, "sess_boss", "ws:x")).toEqual({})
    // a child of the spawner (same tree) takes the task and can read it back
    expect(ledger.linkSession(t.taskId, "sess_child", "sess_boss")).toEqual({ linked: true, taskClaim: "claimed" })
    expect(read(ledger, t.taskId)).toMatchObject({ owner: "sess_child", sessions: ["sess_child"] })
  })

  it("a claimed task is readable by the session that owns it; a root session that cannot read the board only links", () => {
    const { ledger, sessions } = harness()
    const t = mk(ledger, { title: "t", boardId: "tree:sess_boss" })
    sessions.set("sess_child", { parentSessionId: "sess_boss" })
    expect(ledger.linkSession(t.taskId, "sess_child", "sess_boss")).toEqual({ linked: true, taskClaim: "claimed" })
    expect(ledger.get(t.taskId, { kind: "session", sessionId: "sess_child" })?.owner).toBe("sess_child")

    // an operator spawns a ROOT session on a task of another tree's board
    const other = mk(ledger, { title: "t2", boardId: "tree:sess_boss" })
    const res = ledger.linkSession(other.taskId, "sess_root", undefined)
    expect(res).toEqual({ linked: true, taskClaim: "linked-only", reason: "board-unreachable" })
    expect(read(ledger, other.taskId)).toMatchObject({ status: "pending", sessions: ["sess_root"] })
    expect(read(ledger, other.taskId).owner).toBeUndefined()
    expect(ledger.get(other.taskId, { kind: "session", sessionId: "sess_root" })).toBeUndefined()
  })

  it("a reader that throws synchronously counts as a failure, is queued again and breaks nothing", async () => {
    const { ledger } = harness()
    let calls = 0
    const reader = ((): Promise<string | null> => {
      calls++
      throw new Error("boom")
    }) as (url: string) => Promise<string | null>
    const linker = createPrTextLinker(ledger, reader)
    linker.opened("sess_a", PR)
    await new Promise(r => setTimeout(r, 0))
    expect(calls).toBe(1)
    await linker.retryPending()
    expect(calls).toBe(2)
    await linker.retryPending()
    await linker.retryPending()
    await linker.retryPending()
    expect(calls).toBeGreaterThanOrEqual(3)
  })

  it("taskRefsInText and mergePrLink", () => {
    const refs = taskRefsInText("Closes task_ab12cd34, fixed task_11111111; see TASK_ab12cd34 and task_22222222.")
    expect([...refs.closing].sort()).toEqual(["task_11111111", "task_ab12cd34"])
    expect([...refs.mentions]).toEqual(["task_22222222"])
    const link = { ...PR, linkedBy: "mention" as const }
    expect(mergePrLink(undefined, link)).toEqual([link])
    expect(mergePrLink([link], link)).toBeUndefined()
  })
})

describe("PR sweep", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const session = (id: string, prs: number[]): ActivityProjectorSession => ({
    id,
    kind: "agent-cli",
    status: "running",
    startedAt: T0,
    openedPrs: prs.map(n => ({ number: n, url: `https://github.com/o/r/pull/${n}`, openedAt: T0 })),
  })

  const sweep = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(PR_SETTLE_SWEEP_INTERVAL_MS)
  }

  it("settles a PR of a session that left the registry, per task, and emits pr:settled", async () => {
    vi.useFakeTimers()
    const { bus, ledger, settled } = harness()
    const t = mk(ledger)
    ledger.linkSession(t.taskId, "sess_gone")
    ledger.linkPr({ ...PR, sessionId: "sess_gone" })
    const asked: string[] = []
    const resolvePrState: PrStateResolver = async url => {
      asked.push(url)
      return { state: "merged", mergedAt: "2026-12-02T09:00:00Z" }
    }
    // the registry no longer knows the session
    const projector = createActivityProjector({
      registry: { list: () => [] },
      sessionEvents: bus,
      supervisor: { list: () => [] },
      taskLedger: ledger,
      resolvePrState,
    })
    await sweep()
    expect(asked).toEqual([PR.url])
    expect(settled).toMatchObject([{ type: "pr:settled", url: PR.url, state: "merged", mergedAt: "2026-12-02T09:00:00Z" }])
    expect(read(ledger, t.taskId).prs).toEqual([
      { ...PR, linkedBy: "claim", state: "merged", mergedAt: "2026-12-02T09:00:00Z" },
    ])
    // settled: not asked again
    await sweep()
    expect(asked).toEqual([PR.url])
    expect(settled).toHaveLength(1)
    projector.dispose()
  })

  it("a verdict already written on a task is adopted after a restart instead of re-asked", async () => {
    vi.useFakeTimers()
    const { bus, ledger } = harness()
    const t = mk(ledger)
    ledger.linkSession(t.taskId, "sess_a")
    ledger.linkPr({ ...PR, sessionId: "sess_a" })
    ledger.settlePr(PR.url, "closed")
    const resolvePrState = vi.fn<PrStateResolver>(async () => "closed")
    const projector = createActivityProjector({
      registry: { list: () => [session("sess_a", [7])] },
      sessionEvents: bus,
      supervisor: { list: () => [] },
      taskLedger: ledger,
      resolvePrState,
    })
    await sweep()
    expect(resolvePrState).not.toHaveBeenCalled()
    expect(projector.list({ kind: "pr", includeTerminal: true })[0]?.state).toBe("cancelled")
    projector.dispose()
  })

  it("15 open PRs, the 12th merges: seen within two sweeps", async () => {
    vi.useFakeTimers()
    const { bus, ledger, settled } = harness()
    const nums = Array.from({ length: 15 }, (_, i) => i + 1)
    const sessions = nums.map(n => session(`sess_${n}`, [n]))
    const resolvePrState: PrStateResolver = async url => (url.endsWith("/pull/12") ? "merged" : "open")
    const projector = createActivityProjector({
      registry: { list: () => sessions },
      sessionEvents: bus,
      supervisor: { list: () => [] },
      taskLedger: ledger,
      resolvePrState,
    })
    await sweep()
    expect(settled).toHaveLength(0)
    await sweep()
    expect(settled.map(s => s.url)).toEqual(["https://github.com/o/r/pull/12"])
    projector.dispose()
  })

  it("the task link is written before pr:settled is emitted", async () => {
    vi.useFakeTimers()
    const { bus, ledger } = harness()
    const t = mk(ledger)
    ledger.linkSession(t.taskId, "sess_a")
    ledger.linkPr({ ...PR, sessionId: "sess_a" })
    let stateAtEvent: string | undefined
    bus.on("pr:settled", () => {
      stateAtEvent = read(ledger, t.taskId).prs?.[0]?.state
    })
    const projector = createActivityProjector({
      registry: { list: () => [] },
      sessionEvents: bus,
      supervisor: { list: () => [] },
      taskLedger: ledger,
      resolvePrState: async () => "merged",
    })
    await sweep()
    expect(stateAtEvent).toBe("merged")
    projector.dispose()
  })

  it("a lost task write is re-applied on the next sweep, without a second pr:settled", async () => {
    vi.useFakeTimers()
    const { bus, ledger, settled } = harness()
    const t = mk(ledger)
    ledger.linkSession(t.taskId, "sess_a")
    ledger.linkPr({ ...PR, sessionId: "sess_a" })
    let failures = 1
    const flaky = {
      snapshot: () => ledger.snapshot(),
      settlePr: (url: string, state: "merged" | "closed", mergedAt?: string) => {
        if (failures-- > 0) throw new Error("write lost")
        return ledger.settlePr(url, state, mergedAt)
      },
    }
    const projector = createActivityProjector({
      registry: { list: () => [] },
      sessionEvents: bus,
      supervisor: { list: () => [] },
      taskLedger: flaky,
      resolvePrState: async () => ({ state: "merged", mergedAt: "2026-12-02T09:00:00Z" }),
    })
    await sweep()
    expect(read(ledger, t.taskId).prs?.[0]?.state).toBeUndefined()
    expect(settled).toHaveLength(1)
    await sweep()
    expect(read(ledger, t.taskId).prs?.[0]).toMatchObject({ state: "merged", mergedAt: "2026-12-02T09:00:00Z" })
    expect(settled).toHaveLength(1)
    projector.dispose()
  })

  it("dispose() drops the verdicts and stops the timer", async () => {
    vi.useFakeTimers()
    const { bus, ledger } = harness()
    const resolvePrState = vi.fn<PrStateResolver>(async () => ({ state: "merged", mergedAt: "2026-12-02T09:00:00Z" }))
    const projector = createActivityProjector({
      registry: { list: () => [session("sess_a", [7])] },
      sessionEvents: bus,
      supervisor: { list: () => [] },
      taskLedger: ledger,
      resolvePrState,
    })
    await sweep()
    expect(projector.list({ kind: "pr", includeTerminal: true })[0]).toMatchObject({ state: "done", endedAt: "2026-12-02T09:00:00Z" })
    projector.dispose()
    expect(projector.list({ kind: "pr", includeTerminal: true })[0]?.state).toBe("pending")
    await sweep()
    expect(resolvePrState).toHaveBeenCalledTimes(1)
  })
})
