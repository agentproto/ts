/**
 * Task steward: one test (at least) per rule, over a real ledger and bus.
 * The journal goes to a temp dir; no model, no daemon.
 */

import { afterEach, describe, expect, it } from "vitest"
import { chmodSync, statSync, truncateSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionEventBus, type SessionEvent, type TaskDigestEvent } from "../sessions/event-bus.js"
import { createTaskLedger, type TaskCaller, type TaskRecord } from "../orchestration/task-ledger.js"
import { attachTaskSteward, createTaskSteward, taskStewardOf, type TaskStewardHandle } from "../orchestration/task-steward.js"
import {
  DEFAULT_TASK_STEWARD_CONFIG,
  STALE_DUPLICATE_MS,
  TASK_STEWARD_ACTOR_ID,
  decideTaskSteward,
  type TaskStewardConfig,
} from "../orchestration/task-steward-rules.js"
import { taskSignalOf } from "../orchestration/task-follow-signal.js"
import { buildInflightView } from "../orchestration/task-views.js"
import { createTaskWake } from "../tasks/idle-wake.js"

const OPERATOR: TaskCaller = { kind: "operator" }
const APPLY: TaskStewardConfig = { ...DEFAULT_TASK_STEWARD_CONFIG, mode: "apply" }
const DRY: TaskStewardConfig = { ...DEFAULT_TASK_STEWARD_CONFIG, mode: "dry-run" }
const PR1 = "https://example.test/o/r/pull/1"
const PR2 = "https://example.test/o/r/pull/2"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function harness(config: { current: TaskStewardConfig } = { current: APPLY }, opts: { journalPath?: string; now?: () => number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "task-steward-"))
  dirs.push(dir)
  const journalPath = opts.journalPath ?? join(dir, "task-steward.jsonl")
  const bus = createSessionEventBus()
  const sessions = new Map<string, { meta?: Record<string, string> }>()
  const events: SessionEvent[] = []
  bus.onAny(ev => events.push(ev))
  const ledger = createTaskLedger({
    registry: { get: id => sessions.get(id) },
    sessionEvents: bus,
    supervisor: { attach: () => ({ policyId: "p" }), getStatus: () => undefined, onSettle: () => () => {} },
    gateRunner: async () => ({ passed: false }),
    systemActorId: TASK_STEWARD_ACTOR_ID,
  })
  const make = (path = journalPath): TaskStewardHandle =>
    createTaskSteward({ ledger, events: bus, journalPath: path, loadConfig: async () => config.current, scanIntervalMs: 0, ...(opts.now ? { now: opts.now } : {}) })
  const steward = make()
  const journal = (path = journalPath): Array<Record<string, unknown>> => {
    try {
      return readFileSync(path, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>)
    } catch {
      return []
    }
  }
  const digests = (): TaskDigestEvent[] => events.filter((e): e is TaskDigestEvent => e.type === "task:digest")
  return { bus, ledger, sessions, steward, make, journal, journalPath, events, digests, config }
}
type H = ReturnType<typeof harness>

const mk = (h: H, input: Parameters<H["ledger"]["create"]>[0] = { title: "t" }): TaskRecord => {
  const r = h.ledger.create(input, OPERATOR)
  if (!r.ok) throw new Error("create failed")
  return { ...r.task }
}
const read = (h: H, id: string): TaskRecord => ({ ...h.ledger.get(id, OPERATOR)! })
/** The task is claimed by the session and the session is recorded as spawned for it. */
function spawnFor(h: H, taskId: string, sessionId: string, url: string, number = 1): void {
  h.sessions.set(sessionId, { meta: { taskId } })
  h.ledger.linkPr({ url, number, sessionId })
}
/** The PR sweep's second half: the event, after the tasks carrying the url were updated. */
async function announce(h: H, url: string, state: "merged" | "closed"): Promise<void> {
  h.bus.emit({ type: "pr:settled", url, state, ts: new Date().toISOString() })
  await h.steward.idle()
}
async function settle(h: H, url: string, state: "merged" | "closed"): Promise<void> {
  h.ledger.settlePr(url, state)
  await announce(h, url, state)
}
const stewardWrites = (h: H) => h.events.filter(e => e.type === "task:changed" && e.actorId === TASK_STEWARD_ACTOR_ID)

describe("rule 1: a settled PR closes the task", () => {
  it("a merged PR linked by spawn closes the task with evidence", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    await settle(h, PR1, "merged")
    const done = read(h, t.taskId)
    expect(done.status).toBe("done")
    expect(done.verification).toMatchObject({ kind: "evidence", source: "pr-merged", ref: PR1, by: TASK_STEWARD_ACTOR_ID })
    expect(h.journal()).toMatchObject([{ rule: "pr-settled", outcome: "applied", before: "pending", after: "done", mode: "apply" }])
  })

  it("two PRs: the first merge leaves the task alone, the second closes it", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1, 1)
    h.ledger.linkPr({ url: PR2, number: 2, sessionId: "sess_a" })
    h.ledger.settlePr(PR1, "merged")
    const rev = read(h, t.taskId).rev
    await announce(h, PR1, "merged")
    expect(read(h, t.taskId)).toMatchObject({ status: "pending", rev })
    expect(h.journal()).toHaveLength(0)
    await settle(h, PR2, "merged")
    expect(read(h, t.taskId).status).toBe("done")
    expect(read(h, t.taskId).verification).toMatchObject({ ref: `${PR1}, ${PR2}` })
  })

  it("a task linked by mention only is never closed", async () => {
    const h = harness()
    const t = mk(h)
    h.ledger.linkPr({ url: PR1, number: 1, text: `see ${t.taskId}` })
    expect(read(h, t.taskId).prs?.[0]?.linkedBy).toBe("mention")
    await settle(h, PR1, "merged")
    expect(read(h, t.taskId).status).toBe("pending")
    expect(h.journal()).toHaveLength(0)
  })

  it("a closing word links like spawn and closes", async () => {
    const h = harness()
    const t = mk(h)
    h.ledger.linkPr({ url: PR1, number: 1, text: `Closes ${t.taskId}` })
    await settle(h, PR1, "merged")
    expect(read(h, t.taskId).status).toBe("done")
  })
})

describe("rule 2: a PR closed without merge", () => {
  it("flags the task and does not close it", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    h.ledger.settlePr(PR1, "closed")
    const rev = read(h, t.taskId).rev
    await announce(h, PR1, "closed")
    expect(read(h, t.taskId)).toMatchObject({ status: "pending", rev: rev + 1 })
    expect(h.journal()).toMatchObject([{ rule: "pr-closed", effect: "flag", outcome: "applied" }])
    const mark = JSON.parse(read(h, t.taskId).meta!.flagged!)
    expect(mark).toMatchObject({ reason: `linked PR ${PR1} was closed without merge`, rule: "pr-closed" })
    expect(typeof mark.since).toBe("string")
    h.steward.flushDigest()
    expect(h.digests()[0]?.flagged).toMatchObject([{ taskId: t.taskId }])
  })
})

describe("the flag mark", () => {
  it("is written once: the same reason is not rewritten, and the in-flight view lists it", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    h.ledger.settlePr(PR1, "closed")
    const rev0 = read(h, t.taskId).rev
    await announce(h, PR1, "closed")
    const first = read(h, t.taskId)
    expect(first.meta?.flagged).toBeDefined()
    expect(first.status).toBe("pending")
    // rev is the version: a client holding the pre-mark rev gets a conflict, not a silent overwrite
    expect(first.rev).toBe(rev0 + 1)
    expect(h.ledger.update({ taskId: t.taskId, rev: rev0, title: "late" }, OPERATOR)).toMatchObject({ ok: false, conflict: true })
    expect(h.ledger.applySystem(t.taskId, { status: "cancelled", closedReason: "stale" }, { rev: rev0 })).toMatchObject({ ok: false, stale: true, reason: "rev" })
    // the same decision again: no effect at all
    expect(h.steward.decide({ kind: "pr-settled", url: PR1, state: "closed" }, APPLY)).toEqual([])
    await announce(h, PR1, "closed")
    expect(read(h, t.taskId).meta?.flagged).toBe(first.meta?.flagged)
    expect(h.journal()).toHaveLength(1)
    const view = buildInflightView([read(h, t.taskId)], { now: Date.now() })
    expect(view.toResume.items).toMatchObject([{ taskId: t.taskId, reason: expect.stringContaining("flagged: linked PR") }])
  })
})

describe("rule 3: a finished session", () => {
  it("without evidence: status kept, reviewNeeded set, task released", async () => {
    const h = harness()
    const t = mk(h)
    h.sessions.set("sess_a", { meta: { taskId: t.taskId } })
    h.ledger.claim({ taskId: t.taskId, rev: t.rev }, { kind: "session", sessionId: "sess_a", actsAsOperator: true })
    // The steward decides before the ledger's own exit handler runs.
    const effects = h.steward.decide({ kind: "session-ended", sessionId: "sess_a" }, APPLY)
    expect(effects).toMatchObject([{ type: "note", release: true }])
    h.steward.apply(effects, APPLY)
    expect(read(h, t.taskId)).toMatchObject({ status: "pending", meta: { reviewNeeded: "session ended without evidence" } })
    expect(read(h, t.taskId).owner).toBeUndefined()
  })

  it("through the bus: never done on a session end alone", async () => {
    const h = harness()
    const t = mk(h)
    h.sessions.set("sess_a", { meta: { taskId: t.taskId } })
    h.ledger.claim({ taskId: t.taskId, rev: t.rev }, { kind: "session", sessionId: "sess_a", actsAsOperator: true })
    h.bus.emit({ type: "session:exited", sessionId: "sess_a", status: "exited", ts: new Date().toISOString() })
    await h.steward.idle()
    const after = read(h, t.taskId)
    expect(after.status).toBe("pending")
    expect(after.meta?.reviewNeeded).toBeDefined()
    expect(h.journal().some(l => l.outcome === "applied" && l.effect === "close")).toBe(false)
  })

  it("closes when rule 1 already holds", async () => {
    const config: { current: TaskStewardConfig } = { current: { ...APPLY, mode: "off" } }
    const h = harness(config)
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    h.ledger.claim({ taskId: t.taskId, rev: read(h, t.taskId).rev }, { kind: "session", sessionId: "sess_a", actsAsOperator: true })
    await settle(h, PR1, "merged") // steward off: nothing happens
    expect(read(h, t.taskId).status).toBe("in_progress")
    config.current = APPLY
    h.bus.emit({ type: "session:exited", sessionId: "sess_a", status: "exited", ts: new Date().toISOString() })
    await h.steward.idle()
    expect(read(h, t.taskId).status).toBe("done")
  })
})

describe("rule 4: prerequisites", () => {
  it("a done prerequisite unblocks a dependent whose only missing one it was", async () => {
    const h = harness()
    const a = mk(h, { title: "a" })
    const b = mk(h, { title: "b", blockedBy: [a.taskId] })
    h.ledger.claim({ taskId: a.taskId, rev: a.rev }, OPERATOR)
    h.ledger.update({ taskId: a.taskId, rev: read(h, a.taskId).rev, status: "done" }, OPERATOR)
    await h.steward.idle()
    expect(h.journal()).toMatchObject([{ rule: "prereq-done", effect: "unblock", taskId: b.taskId, outcome: "applied" }])
    h.steward.flushDigest()
    expect(h.digests()[0]).toMatchObject({ unblocked: [b.taskId] })
  })

  it("a dependent with another missing prerequisite is not announced", async () => {
    const h = harness()
    const a = mk(h, { title: "a" })
    const c = mk(h, { title: "c" })
    mk(h, { title: "b", blockedBy: [a.taskId, c.taskId] })
    h.ledger.claim({ taskId: a.taskId, rev: a.rev }, OPERATOR)
    h.ledger.update({ taskId: a.taskId, rev: read(h, a.taskId).rev, status: "done" }, OPERATOR)
    await h.steward.idle()
    expect(h.journal()).toHaveLength(0)
  })

  it("a cancelled prerequisite flags the dependent", async () => {
    const h = harness()
    const a = mk(h, { title: "a" })
    const b = mk(h, { title: "b", blockedBy: [a.taskId] })
    h.ledger.update({ taskId: a.taskId, rev: a.rev, status: "cancelled" }, OPERATOR)
    await h.steward.idle()
    expect(h.journal()).toMatchObject([{ rule: "prereq-failed", effect: "flag", taskId: b.taskId }])
    expect(read(h, b.taskId).status).toBe("pending")
  })
})

describe("rule 5: duplicates (pure rules)", () => {
  const rec = (over: Partial<TaskRecord>): TaskRecord => ({
    taskId: "task_00000001", boardId: "b", title: "t", status: "pending", createdBy: "op", rev: 0,
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", ...over,
  })
  const NOW = Date.parse("2026-12-01T00:00:00.000Z") + STALE_DUPLICATE_MS + 1

  it("the same idempotencyKey on two open tasks cancels the newer one", () => {
    const older = rec({ taskId: "task_00000001", idempotencyKey: "k" })
    const newer = rec({ taskId: "task_00000002", idempotencyKey: "k", createdAt: "2026-12-02T00:00:00.000Z" })
    expect(decideTaskSteward({ kind: "scan" }, [newer, older], APPLY, NOW)).toMatchObject([
      { type: "cancel-duplicate", taskId: "task_00000002", duplicateOf: "task_00000001", rev: 0 },
    ])
  })

  it("same title and description, untouched for 7 days: flagged, never cancelled", () => {
    const a = rec({ taskId: "task_00000001", description: "same" })
    const b = rec({ taskId: "task_00000002", description: "same", createdAt: "2026-12-02T00:00:00.000Z" })
    expect(decideTaskSteward({ kind: "scan" }, [a, b], APPLY, NOW)).toMatchObject([{ type: "flag", rule: "duplicate-probable", taskId: "task_00000002" }])
    // touched recently: nothing
    expect(decideTaskSteward({ kind: "scan" }, [a, b], APPLY, Date.parse("2026-12-03T00:00:00.000Z"))).toEqual([])
  })

  it("same title with different descriptions: nothing", () => {
    const a = rec({ taskId: "task_00000001", description: "one" })
    const b = rec({ taskId: "task_00000002", description: "two" })
    expect(decideTaskSteward({ kind: "scan" }, [a, b], APPLY, NOW)).toEqual([])
  })

  it("a duplicate on a protected board is skipped, not cancelled", () => {
    const older = rec({ taskId: "task_00000001", idempotencyKey: "k" })
    const newer = rec({ taskId: "task_00000002", idempotencyKey: "k", createdAt: "2026-12-02T00:00:00.000Z" })
    const cfg = { ...APPLY, excludeBoards: ["b"] }
    expect(decideTaskSteward({ kind: "scan" }, [older, newer], cfg, NOW)).toMatchObject([{ type: "skip", reason: "excluded-board" }])
  })

  it("the steward cancels a duplicate with closedReason and a link to the other", async () => {
    const h = harness()
    const older = mk(h, { title: "x" })
    const newer = mk(h, { title: "y" })
    const effects = decideTaskSteward(
      { kind: "scan" },
      [{ ...older, idempotencyKey: "k" }, { ...read(h, newer.taskId), idempotencyKey: "k", createdAt: "2999-01-01T00:00:00.000Z" }],
      APPLY,
      Date.now(),
    )
    h.steward.apply(effects, APPLY)
    expect(read(h, newer.taskId)).toMatchObject({ status: "cancelled", closedReason: "duplicate", meta: { systemReason: `duplicate of ${older.taskId}` } })
    expect(read(h, older.taskId).status).toBe("pending")
  })
})

describe("never touches", () => {
  it("a human-owned task", async () => {
    const h = harness()
    const t = mk(h, { title: "t", owner: "human" })
    spawnFor(h, t.taskId, "sess_a", PR1)
    h.ledger.settlePr(PR1, "merged")
    const rev = read(h, t.taskId).rev
    await announce(h, PR1, "merged")
    expect(read(h, t.taskId)).toMatchObject({ status: "pending", rev })
    expect(h.journal()).toMatchObject([{ outcome: "skipped", detail: "human-owner" }])
  })

  it("a task with a hold", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    h.ledger.update({ taskId: t.taskId, rev: read(h, t.taskId).rev, hold: { kind: "external", reason: "waiting" } }, OPERATOR)
    await settle(h, PR1, "merged")
    expect(read(h, t.taskId).status).toBe("pending")
    expect(h.journal()).toMatchObject([{ outcome: "skipped", detail: "hold" }])
  })

  it("an awaiting_approval task", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    h.ledger.claim({ taskId: t.taskId, rev: read(h, t.taskId).rev }, OPERATOR)
    h.ledger.linkApproval(t.taskId, "apr_1", OPERATOR)
    expect(read(h, t.taskId).status).toBe("awaiting_approval")
    await settle(h, PR1, "merged")
    expect(read(h, t.taskId).status).toBe("awaiting_approval")
    expect(h.journal()).toMatchObject([{ outcome: "skipped", detail: "awaiting-approval" }])
  })

  it("a board in excludeBoards", async () => {
    const h = harness({ current: { ...APPLY, excludeBoards: ["ws:default"] } })
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    await settle(h, PR1, "merged")
    expect(read(h, t.taskId).status).toBe("pending")
    expect(h.journal()).toMatchObject([{ outcome: "skipped", detail: "excluded-board" }])
  })
})

describe("writes", () => {
  it("a task reopened between the decision and the write: stale, nothing written", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    h.ledger.settlePr(PR1, "merged")
    const effects = h.steward.decide({ kind: "pr-settled", url: PR1, state: "merged" }, APPLY)
    expect(effects).toMatchObject([{ type: "close" }])
    // The task is edited before the write lands.
    h.ledger.update({ taskId: t.taskId, rev: read(h, t.taskId).rev, title: "edited" }, OPERATOR)
    const before = read(h, t.taskId)
    h.steward.apply(effects, APPLY)
    expect(read(h, t.taskId)).toMatchObject({ status: "pending", rev: before.rev })
    expect(h.journal()).toMatchObject([{ outcome: "stale", detail: "rev" }])
    expect(stewardWrites(h)).toHaveLength(0)
  })

  it("dry-run: zero writes, journal filled, no digest", async () => {
    const h = harness({ current: DRY })
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    h.ledger.settlePr(PR1, "merged")
    const rev = read(h, t.taskId).rev
    await announce(h, PR1, "merged")
    expect(read(h, t.taskId)).toMatchObject({ status: "pending", rev })
    expect(h.journal()).toMatchObject([{ rule: "pr-settled", outcome: "dry-run", mode: "dry-run" }])
    expect(stewardWrites(h)).toHaveLength(0)
    h.steward.flushDigest()
    expect(h.digests()).toHaveLength(0)
  })

  it("the same event replayed after a restart writes once", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    await settle(h, PR1, "merged")
    expect(read(h, t.taskId).status).toBe("done")
    // The task is reopened; a new steward rebuilds its applied keys from the journal.
    h.ledger.update({ taskId: t.taskId, rev: read(h, t.taskId).rev, status: "pending" }, OPERATOR)
    h.steward.dispose()
    const again = h.make()
    h.bus.emit({ type: "pr:settled", url: PR1, state: "merged", ts: new Date().toISOString() })
    await again.idle()
    expect(read(h, t.taskId).status).toBe("pending")
    expect(stewardWrites(h).filter(e => e.type === "task:changed" && e.status === "done")).toHaveLength(1)
    again.dispose()
  })

  it("the journal lives where it was told, one JSON line per decision", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    await settle(h, PR1, "merged")
    const lines = readFileSync(h.journalPath, "utf8").trim().split("\n")
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toMatchObject({ taskId: t.taskId, key: expect.stringContaining("|close|"), evidence: [PR1] })
  })
})

describe("digest and follows", () => {
  it("a steward write does not wake task-changed follows and arrives in the digest", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    await settle(h, PR1, "merged")
    const changed = stewardWrites(h)
    expect(changed.length).toBeGreaterThan(0)
    for (const ev of changed) if (ev.type === "task:changed") expect(taskSignalOf(ev)).toBeUndefined()
    // an ordinary actor still wakes
    const other = h.events.find(e => e.type === "task:changed" && e.actorId !== TASK_STEWARD_ACTOR_ID)
    expect(other?.type === "task:changed" && taskSignalOf(other)?.event).toBe("task-changed")
    h.steward.flushDigest()
    const digest = h.digests()
    expect(digest).toMatchObject([{ boardId: read(h, t.taskId).boardId, closed: [t.taskId], flagged: [], unblocked: [] }])
    expect(taskSignalOf(digest[0]!)).toMatchObject({ event: "task-digest", boardId: digest[0]!.boardId, detail: "closed 1, flagged 0, unblocked 0" })
  })

  it("emits the digest after the window", async () => {
    const h = harness({ current: { ...APPLY, digestWindowMs: 1_000 } })
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    await settle(h, PR1, "merged")
    await new Promise(r => setTimeout(r, 1_100))
    expect(h.digests()).toHaveLength(1)
  })
})

describe("idle wake", () => {
  const owner = { id: "sess_a", kind: "agent-cli", status: "running", startedAt: "2026-12-01T00:00:00.000Z" }

  it("a steward write does not trigger a nudge", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    h.ledger.claim({ taskId: t.taskId, rev: read(h, t.taskId).rev }, { kind: "session", sessionId: "sess_a", actsAsOperator: true })
    const prompts: string[] = []
    const registry = { get: () => owner as never, enqueuePrompt: async (id: string) => void prompts.push(id) } as never
    const later = () => Date.now() + 3 * 3_600_000
    // control: left alone, the owner is nudged
    await createTaskWake(h.ledger, registry, () => false, later).sweep()
    expect(prompts).toEqual(["sess_a"])
    prompts.length = 0
    await settle(h, PR1, "merged")
    expect(read(h, t.taskId).status).toBe("done")
    await createTaskWake(h.ledger, registry, () => false, later).sweep()
    expect(prompts).toEqual([])
  })

  it("a flag on an in_progress task with a live owner bumps rev but not updatedAt, and does not re-arm the reminder", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    h.ledger.claim({ taskId: t.taskId, rev: read(h, t.taskId).rev }, { kind: "session", sessionId: "sess_a", actsAsOperator: true })
    const prompts: string[] = []
    const registry = { get: () => owner as never, enqueuePrompt: async (id: string) => void prompts.push(id) } as never
    const later = () => Date.now() + 3 * 3_600_000
    const wake = createTaskWake(h.ledger, registry, () => false, later)
    await wake.sweep()
    expect(prompts).toEqual(["sess_a"]) // the one reminder for this revision
    // The PR sweep's own link write bumps the revision (not the steward's doing): settle it first, let that reminder go out.
    await new Promise(r => setTimeout(r, 5))
    h.ledger.settlePr(PR1, "closed")
    await wake.sweep()
    expect(prompts).toEqual(["sess_a", "sess_a"])
    const before = read(h, t.taskId)
    await announce(h, PR1, "closed")
    const after = read(h, t.taskId)
    expect(after.meta?.flagged).toBeDefined()
    expect(after).toMatchObject({ status: "in_progress", owner: "sess_a", rev: before.rev + 1, updatedAt: before.updatedAt })
    await wake.sweep()
    expect(prompts).toEqual(["sess_a", "sess_a"]) // the steward's mark did not re-arm it
  })

  it("a flag keeps the status and updatedAt of an in_progress task", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    h.ledger.claim({ taskId: t.taskId, rev: read(h, t.taskId).rev }, { kind: "session", sessionId: "sess_a", actsAsOperator: true })
    h.ledger.settlePr(PR1, "closed")
    const before = read(h, t.taskId)
    await announce(h, PR1, "closed")
    expect(read(h, t.taskId)).toMatchObject({ rev: before.rev + 1, updatedAt: before.updatedAt, status: "in_progress" })
  })
})

describe("durability", () => {
  it.skipIf(process.platform === "win32")("keeps the journal and keys private and rotates during a run", async () => {
    const h = harness()
    try {
      const keys = h.journalPath.replace(/\.jsonl$/, ".keys")
      const first = mk(h)
      spawnFor(h, first.taskId, "sess_a", PR1)
      await settle(h, PR1, "merged")
      const firstModes = [h.journalPath, keys].map(path => statSync(path).mode & 0o777)

      chmodSync(keys, 0o644)
      chmodSync(h.journalPath, 0o644)
      truncateSync(h.journalPath, 8 * 1024 * 1024 + 1)
      const second = mk(h)
      spawnFor(h, second.taskId, "sess_b", PR2, 2)
      await settle(h, PR2, "merged")

      expect(statSync(keys).mode & 0o777).toBe(0o600)
      expect(statSync(h.journalPath).mode & 0o777).toBe(0o600)
      expect(statSync(`${h.journalPath}.1`).mode & 0o777).toBe(0o600)
      expect(firstModes).toEqual([0o600, 0o600])
      expect(h.journal()).toMatchObject([{ taskId: second.taskId, outcome: "applied" }])
    } finally {
      h.steward.dispose()
    }
  })

  it("the applied keys survive a journal that is gone or too big to read back", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    await settle(h, PR1, "merged")
    h.steward.dispose()
    writeFileSync(h.journalPath, "") // the journal tail no longer holds the line
    h.ledger.update({ taskId: t.taskId, rev: read(h, t.taskId).rev, status: "pending" }, OPERATOR)
    const again = h.make()
    h.bus.emit({ type: "pr:settled", url: PR1, state: "merged", ts: new Date().toISOString() })
    await again.idle()
    expect(read(h, t.taskId).status).toBe("pending")
    again.dispose()
  })

  it("a digest still pending at shutdown is emitted", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    await settle(h, PR1, "merged")
    expect(h.digests()).toHaveLength(0)
    h.steward.dispose()
    expect(h.digests()).toMatchObject([{ closed: [t.taskId] }])
  })

  it("status with limit 0 returns no journal line", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    await settle(h, PR1, "merged")
    expect((await h.steward.status(0)).journal).toEqual([])
    expect((await h.steward.status(5)).journal).toHaveLength(1)
  })
})

describe("status", () => {
  it("reports mode, counters and the journal tail, and is reachable from the ledger", async () => {
    const h = harness()
    const t = mk(h)
    spawnFor(h, t.taskId, "sess_a", PR1)
    await settle(h, PR1, "merged")
    h.steward.flushDigest()
    const s = await h.steward.status(5)
    expect(s).toMatchObject({ mode: "apply", counters: { "pr-settled": { applied: 1 } }, lastDigest: { closed: 1 } })
    expect(s.journal).toHaveLength(1)
    attachTaskSteward(h.ledger, h.steward)
    expect(taskStewardOf(h.ledger)).toBe(h.steward)
  })
})
