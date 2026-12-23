/**
 * Task steward daily sweep: pure rules over task snapshots, a session lineage
 * snapshot, the config and a clock. No I/O, no clock reads.
 *
 * Two jobs:
 *  - stale / expired work: flag first (`meta.flagged`), cancel only when nobody
 *    wrote to the task for `closeAfterFlagDays` after the flag. Any write moves
 *    `updatedAt` past the flag and clears the countdown. Never `done`.
 *  - finished `tree:<root>` boards: once the root's whole lineage has been
 *    finished for `treeQuietDays`, open tasks without evidence are cancelled
 *    (`lineage-ended`); a root replaced by a live successor hands its tasks
 *    over; what cannot be cancelled (open PR, hold, awaiting approval, human
 *    owner) is flagged, and moved to `orphanBoard` when one is configured.
 *
 * `human`-owned, `awaiting_approval`, `hold` and `excludeBoards` tasks are
 * never written: when a flag is due the effect is a `notice` (journal and
 * digest only). An `operator`/`human`-held `in_progress` task is flagged,
 * never released or closed.
 */

import { flaggedMark, prVerdict, protectedReason } from "./task-steward-rules.js"
import type { TaskStewardConfig, TaskStewardEffect, TaskStewardRule } from "./task-steward-rules.js"
import type { TaskRecord } from "./task-ledger.js"

const DAY_MS = 86_400_000
const WALK_CAP = 64
const SWEEP_RULES: readonly string[] = ["sweep-stale", "sweep-expired", "sweep-operator", "sweep-lineage"]

/** The slice of a session descriptor the sweep reads. */
export interface SweepSession {
  id: string
  parentSessionId?: string
  status: string
  startedAt: string
  endedAt?: string
  lastActivityAt?: string
  keepAlive?: boolean
  resumable?: boolean
  endedReason?: string
  continuedTo?: string
  /** Declared replacement (`agent_start.succeeds`, adoption, restart handover), set without `continuedTo`. */
  succeededBy?: string
  succeeds?: string
  /** Archived, deliberately ended or superseded: the one retirement predicate, evaluated by the caller. */
  retired?: boolean
}

export interface SweepInput {
  tasks: readonly TaskRecord[]
  sessions: readonly SweepSession[]
  config: TaskStewardConfig
  now: number
  /** False when no session registry is wired: `tree:*` boards are then left alone (an empty lineage would read as finished). */
  lineageKnown?: boolean
}

type SweepEffect = TaskStewardEffect

const isOpenStatus = (t: TaskRecord): boolean => t.status === "pending" || t.status === "in_progress" || t.status === "awaiting_approval"
const isLive = (s: SweepSession): boolean => s.status === "running" || s.status === "starting"
/** Can still do work: running, pinned, or reaped for idleness and still resumable (a retired row never is). */
const canWork = (s: SweepSession): boolean =>
  isLive(s) || s.keepAlive === true || (!s.retired && s.resumable !== false && s.endedReason === "idle-reaped")

export function sweepDayBucket(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

function sweepBase(task: TaskRecord, rule: TaskStewardRule, tail: string): Pick<SweepEffect, "taskId" | "boardId" | "before" | "rule" | "key" | "evidence"> {
  return { taskId: task.taskId, boardId: task.boardId, before: task.status, rule, key: `${task.taskId}|${rule}|${tail}`, evidence: [] }
}

/** The writable flag, or a notice when the ledger would refuse to write one. */
function flagOrNotice(task: TaskRecord, config: TaskStewardConfig, rule: TaskStewardRule, reason: string, now: number): SweepEffect | undefined {
  if (flaggedMark(task)?.reason === reason) return undefined
  const b = sweepBase(task, rule, `flag|${sweepDayBucket(now)}`)
  const why = protectedReason(task, config)
  if (why === "excluded-board") return undefined
  if (why !== undefined) return { ...b, type: "notice", reason }
  return { ...b, type: "flag", rev: task.rev, reason }
}

// ── stale, expired, operator-held ────────────────────────────────────

function ownerIsLive(task: TaskRecord, byId: ReadonlyMap<string, SweepSession>): boolean {
  if (task.owner === undefined) return false
  const s = byId.get(task.owner)
  return s !== undefined && isLive(s)
}

type Cause = { rule: "sweep-stale" | "sweep-expired" | "sweep-operator"; reason: "stale" | "expired" | "operator-held"; closes: boolean }

/** Why the task is a sweep candidate today, if it is. */
function causeOf(task: TaskRecord, byId: ReadonlyMap<string, SweepSession>, config: TaskStewardConfig, now: number): Cause | undefined {
  if (!isOpenStatus(task) || ownerIsLive(task, byId)) return undefined
  const idle = now - Date.parse(task.updatedAt)
  const heldByPerson = task.owner === "operator" || task.owner === "human"
  // A person's task is flagged, never closed: the person owns it.
  if (heldByPerson && task.status === "in_progress") {
    return idle > config.staleDays * DAY_MS ? { rule: "sweep-operator", reason: "operator-held", closes: false } : undefined
  }
  // A task with an open PR is flagged, never cancelled: the PR is the work.
  const closes = !heldByPerson && prVerdict(task).open.length === 0
  if (task.expiresAt !== undefined && Date.parse(task.expiresAt) <= now) return { rule: "sweep-expired", reason: "expired", closes }
  if (task.status === "pending" && idle > config.staleDays * DAY_MS) return { rule: "sweep-stale", reason: "stale", closes }
  return undefined
}

function staleSweep(task: TaskRecord, byId: ReadonlyMap<string, SweepSession>, config: TaskStewardConfig, now: number): SweepEffect | undefined {
  if (config.excludeBoards.includes(task.boardId)) return undefined
  const mark = flaggedMark(task)
  const ours = mark !== undefined && SWEEP_RULES.includes(mark.rule)
  if (mark !== undefined && !ours) return undefined // another rule's flag: a person decides
  const cause = causeOf(task, byId, config, now)
  if (ours) {
    const since = Date.parse(mark.since)
    // A write after the flag: the countdown is over, the mark goes.
    if (Number.isFinite(since) && Date.parse(task.updatedAt) > since) {
      if (protectedReason(task, config) !== undefined) return undefined
      return { ...sweepBase(task, mark.rule as TaskStewardRule, `unflag|${task.updatedAt}`), type: "unflag", rev: task.rev }
    }
    // A lineage flag nobody answered: a stale or expired cause supersedes it, with a fresh countdown from this pass.
    if (mark.rule === "sweep-lineage") return cause ? flagOrNotice(task, config, cause.rule, cause.reason, now) : undefined
    // A stale flag whose task then expired is cancelled as expired, on the countdown already running.
    const sameCause = cause?.rule === mark.rule || (cause?.rule === "sweep-expired" && mark.rule === "sweep-stale")
    if (!cause || !cause.closes || !sameCause || !Number.isFinite(since)) return undefined
    if (now - since < config.closeAfterFlagDays * DAY_MS) return undefined
    if (protectedReason(task, config) !== undefined) return undefined
    return {
      ...sweepBase(task, cause.rule, `cancel|${mark.since}`),
      type: "cancel",
      rev: task.rev,
      closedReason: cause.reason === "expired" ? "expired" : "stale",
    }
  }
  return cause ? flagOrNotice(task, config, cause.rule, cause.reason, now) : undefined
}

// ── finished tree boards ─────────────────────────────────────────────

/** The session that replaced `id`: `continuedTo`, else the declared `succeededBy`, else a row declaring `succeeds: id`. */
function successorMap(sessions: readonly SweepSession[]): Map<string, string> {
  const ids = new Set(sessions.map(s => s.id))
  const next = new Map<string, string>()
  for (const s of sessions) {
    const to = s.continuedTo ?? s.succeededBy
    if (to !== undefined && ids.has(to)) next.set(s.id, to)
  }
  for (const s of sessions) if (s.succeeds !== undefined && ids.has(s.succeeds) && !next.has(s.succeeds)) next.set(s.succeeds, s.id)
  return next
}

/** `id` and everything attached to it: spawn descendants and successors, to a fixpoint. */
function lineageOf(rootId: string, sessions: readonly SweepSession[]): SweepSession[] {
  const byId = new Map(sessions.map(s => [s.id, s]))
  const successors = successorMap(sessions)
  const members = new Set<string>([rootId])
  let grew = true
  for (let i = 0; grew && i < WALK_CAP; i++) {
    grew = false
    for (const s of sessions) {
      if (members.has(s.id)) continue
      if ((s.parentSessionId !== undefined && members.has(s.parentSessionId))) {
        members.add(s.id)
        grew = true
      }
    }
    for (const id of [...members]) {
      const next = successors.get(id)
      if (next !== undefined && !members.has(next)) {
        members.add(next)
        grew = true
      }
    }
  }
  return [...members].map(id => byId.get(id)).filter((s): s is SweepSession => s !== undefined)
}

function chainEnd(rootId: string, successors: ReadonlyMap<string, string>, byId: ReadonlyMap<string, SweepSession>): string | undefined {
  let current = rootId
  const seen = new Set([rootId])
  for (let i = 0; i < WALK_CAP; i++) {
    const next = successors.get(current)
    if (!next || seen.has(next) || !byId.has(next)) break
    seen.add(next)
    current = next
  }
  return current === rootId ? undefined : current
}

function rootOf(id: string, byId: ReadonlyMap<string, SweepSession>): string {
  let current = id
  for (let i = 0; i < WALK_CAP; i++) {
    const parent = byId.get(current)?.parentSessionId
    if (!parent || !byId.has(parent)) break
    current = parent
  }
  return current
}

const lastTouch = (s: SweepSession): number => Math.max(Date.parse(s.endedAt ?? "") || 0, Date.parse(s.lastActivityAt ?? "") || 0, Date.parse(s.startedAt) || 0)

function hasEvidence(task: TaskRecord): boolean {
  const v = prVerdict(task)
  return v.open.length + v.merged.length + v.closed.length > 0 || task.verification !== undefined
}

function lineageEffect(task: TaskRecord, config: TaskStewardConfig, now: number, mode: "end" | { moveTo: string }): SweepEffect | undefined {
  if (!isOpenStatus(task) || config.excludeBoards.includes(task.boardId)) return undefined
  const day = sweepDayBucket(now)
  if (typeof mode === "object") {
    const b = sweepBase(task, "sweep-lineage", `move|${mode.moveTo}`)
    const why = protectedReason(task, config)
    return why !== undefined ? { ...b, key: `${b.key}|${day}`, type: "notice", reason: "lineage-moved" } : { ...b, type: "move", rev: task.rev, toBoard: mode.moveTo }
  }
  const why = protectedReason(task, config)
  if (why === undefined && !hasEvidence(task)) {
    return { ...sweepBase(task, "sweep-lineage", "cancel"), type: "cancel", rev: task.rev, closedReason: "lineage-ended" }
  }
  // Open PR, hold, awaiting approval, human owner, or any PR trail: a person decides.
  const reason = "lineage-ended"
  // Any sweep mark already on the task (this one, or a stale/expired countdown) is left to run: no rewrite.
  const existing = flaggedMark(task)
  const alreadyFlagged = existing !== undefined && SWEEP_RULES.includes(existing.rule)
  if (why !== undefined) return alreadyFlagged ? undefined : { ...sweepBase(task, "sweep-lineage", `flag|${day}`), type: "notice", reason }
  if (config.orphanBoard !== undefined && task.boardId !== config.orphanBoard) {
    return { ...sweepBase(task, "sweep-lineage", `orphan|${config.orphanBoard}`), type: "move", rev: task.rev, toBoard: config.orphanBoard, flagReason: reason }
  }
  return alreadyFlagged ? undefined : { ...sweepBase(task, "sweep-lineage", `flag|${day}`), type: "flag", rev: task.rev, reason }
}

function treeSweep(tasks: readonly TaskRecord[], sessions: readonly SweepSession[], config: TaskStewardConfig, now: number): Map<string, SweepEffect> {
  const out = new Map<string, SweepEffect>()
  const byId = new Map(sessions.map(s => [s.id, s]))
  const successors = successorMap(sessions)
  const boards = new Map<string, TaskRecord[]>()
  for (const t of tasks) {
    if (!t.boardId.startsWith("tree:") || !isOpenStatus(t)) continue
    boards.set(t.boardId, [...(boards.get(t.boardId) ?? []), t])
  }
  for (const [boardId, open] of boards) {
    const rootId = boardId.slice("tree:".length)
    const end = chainEnd(rootId, successors, byId)
    const successor = end !== undefined ? byId.get(end) : undefined
    if (successor !== undefined && canWork(successor)) {
      // The root was replaced by a live session: its work follows it.
      const toBoard = `tree:${rootOf(successor.id, byId)}`
      if (toBoard === boardId) continue
      for (const t of open) {
        const e = lineageEffect(t, config, now, { moveTo: toBoard })
        if (e) out.set(t.taskId, e)
      }
      continue
    }
    const members = lineageOf(rootId, sessions)
    if (members.some(canWork)) continue // a lineage still alive is never closed
    const quietSince = Math.max(0, ...members.map(lastTouch), ...open.map(t => Date.parse(t.updatedAt) || 0))
    if (now - quietSince < config.treeQuietDays * DAY_MS) continue
    for (const t of open) {
      const e = lineageEffect(t, config, now, "end")
      if (e) out.set(t.taskId, e)
    }
  }
  return out
}

/** The effects of one daily sweep. */
export function decideTaskSweep(input: SweepInput): SweepEffect[] {
  const { tasks, sessions, config, now } = input
  const byId = new Map(sessions.map(s => [s.id, s]))
  const lineage = input.lineageKnown === false ? new Map<string, SweepEffect>() : treeSweep(tasks, sessions, config, now)
  const out: SweepEffect[] = [...lineage.values()]
  for (const task of tasks) {
    if (lineage.has(task.taskId)) continue
    const e = staleSweep(task, byId, config, now)
    if (e) out.push(e)
  }
  return out
}
