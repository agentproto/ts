/**
 * Task steward rules: pure, model-free decisions over task snapshots.
 *
 * Input: one trigger (derived from a bus event), copies of the tasks, the
 * config and a clock. Output: the effects the steward intends, each with its
 * rule id, an occurrence key and the evidence it rests on. No I/O, no clock
 * reads, no ledger access: `task-steward.ts` journals and applies them.
 */

import { readiness } from "./task-ledger-types.js"
import type { TaskRecord, TaskStatus } from "./task-ledger.js"

/** The actor id the ledger stamps on the steward's writes (`systemActorId`). */
export const TASK_STEWARD_ACTOR_ID = "steward"

export type TaskStewardMode = "off" | "dry-run" | "apply"

export interface TaskStewardConfig {
  mode: TaskStewardMode
  /** Boards the steward never touches. */
  excludeBoards: readonly string[]
  /** How long a board's moves are grouped before one digest is emitted. */
  digestWindowMs: number
}

export const DEFAULT_TASK_STEWARD_CONFIG: TaskStewardConfig = {
  mode: "dry-run",
  excludeBoards: [],
  digestWindowMs: 10 * 60_000,
}

export const TASK_STEWARD_RULES = [
  "pr-settled",
  "pr-closed",
  "session-ended",
  "prereq-done",
  "prereq-failed",
  "duplicate-key",
  "duplicate-probable",
] as const
export type TaskStewardRule = (typeof TASK_STEWARD_RULES)[number]

export type TaskStewardTrigger =
  | { kind: "pr-settled"; url: string; state: "merged" | "closed" }
  | { kind: "session-ended"; sessionId: string }
  /** Tasks that may have just reached a closed status (ids; the snapshot says which did). */
  | { kind: "task-closed"; taskIds: readonly string[] }
  | { kind: "scan" }

interface EffectBase {
  taskId: string
  boardId: string
  /** Task status when the decision was taken. */
  before: TaskStatus
  rule: TaskStewardRule
  /** `taskId|rule|evidence`: the same occurrence is never applied twice. */
  key: string
  /** What the decision rests on (urls, ids). */
  evidence: string[]
}

export type TaskStewardEffect =
  | (EffectBase & { type: "close"; rev: number; evidenceRef: string })
  | (EffectBase & { type: "cancel-duplicate"; rev: number; duplicateOf: string })
  | (EffectBase & { type: "note"; rev: number; note: string; release: boolean })
  | (EffectBase & { type: "flag"; reason: string })
  | (EffectBase & { type: "unblock"; reason: string })
  /** A rule fired but a "never touches" guard blocked it. */
  | (EffectBase & { type: "skip"; reason: string })

export const STALE_DUPLICATE_MS = 7 * 86_400_000

const isOpen = (t: TaskRecord): boolean => t.status === "pending" || t.status === "in_progress" || t.status === "awaiting_approval"

/** Why the steward must not touch this task, if it must not. */
export function protectedReason(task: TaskRecord, config: Pick<TaskStewardConfig, "excludeBoards">): string | undefined {
  if (task.owner === "human") return "human-owner"
  if (task.status === "awaiting_approval") return "awaiting-approval"
  if (task.hold) return "hold"
  if (config.excludeBoards.includes(task.boardId)) return "excluded-board"
  return undefined
}

/** The PR links that can close a task: everything but a plain mention. */
const closingLinks = (task: TaskRecord) => (task.prs ?? []).filter(p => p.linkedBy !== "mention")

/**
 * Rule 1 verdict over ALL the task's closing links: done only when none is
 * still open, at least one merged and none closed unmerged.
 */
export function prVerdict(task: TaskRecord): { done: boolean; merged: string[]; closed: string[]; open: string[] } {
  const links = closingLinks(task)
  const merged = links.filter(p => p.state === "merged").map(p => p.url)
  const closed = links.filter(p => p.state === "closed").map(p => p.url)
  const open = links.filter(p => p.state === undefined).map(p => p.url)
  return { done: open.length === 0 && closed.length === 0 && merged.length > 0, merged, closed, open }
}

function base(task: TaskRecord, rule: TaskStewardRule, evidence: string[]): EffectBase {
  return {
    taskId: task.taskId,
    boardId: task.boardId,
    before: task.status,
    rule,
    key: `${task.taskId}|${rule}|${[...evidence].sort().join(",")}`,
    evidence,
  }
}

/** A guard-aware effect: the intended one, or a `skip` when the task is protected. */
function guarded(
  task: TaskRecord,
  config: TaskStewardConfig,
  rule: TaskStewardRule,
  evidence: string[],
  make: (b: EffectBase) => TaskStewardEffect,
): TaskStewardEffect {
  const b = base(task, rule, evidence)
  const why = protectedReason(task, config)
  return why ? { ...b, type: "skip", reason: why } : make(b)
}

function closeEffect(task: TaskRecord, config: TaskStewardConfig, rule: TaskStewardRule): TaskStewardEffect | undefined {
  const verdict = prVerdict(task)
  if (!verdict.done) return undefined
  // One occurrence however it was reached (PR event or session end).
  return guarded(task, config, rule, verdict.merged, b => ({
    ...b,
    key: `${task.taskId}|close|${[...verdict.merged].sort().join(",")}`,
    type: "close",
    rev: task.rev,
    evidenceRef: verdict.merged.join(", "),
  }))
}

function prSettled(tasks: readonly TaskRecord[], t: Extract<TaskStewardTrigger, { kind: "pr-settled" }>, config: TaskStewardConfig): TaskStewardEffect[] {
  const out: TaskStewardEffect[] = []
  for (const task of tasks) {
    if (!isOpen(task)) continue
    if (!closingLinks(task).some(p => p.url === t.url)) continue
    if (t.state === "closed") {
      out.push(guarded(task, config, "pr-closed", [t.url], b => ({ ...b, type: "flag", reason: `linked PR ${t.url} was closed without merge` })))
      continue
    }
    const effect = closeEffect(task, config, "pr-settled")
    if (effect) out.push(effect)
  }
  return out
}

function sessionEnded(tasks: readonly TaskRecord[], t: Extract<TaskStewardTrigger, { kind: "session-ended" }>, config: TaskStewardConfig): TaskStewardEffect[] {
  const out: TaskStewardEffect[] = []
  for (const task of tasks) {
    if (!isOpen(task)) continue
    if (task.owner !== t.sessionId && !(task.owner === undefined && task.sessions?.includes(t.sessionId))) continue
    const closing = closeEffect(task, config, "session-ended")
    if (closing) {
      out.push(closing)
      continue
    }
    // Never done on a session end alone: leave a note and give the task back.
    const release = task.owner === t.sessionId
    if (!release && task.meta?.reviewNeeded !== undefined) continue
    out.push(
      guarded(task, config, "session-ended", [t.sessionId], b => ({
        ...b,
        type: "note",
        rev: task.rev,
        note: "session ended without evidence",
        release,
      })),
    )
  }
  return out
}

function prerequisites(tasks: readonly TaskRecord[], t: Extract<TaskStewardTrigger, { kind: "task-closed" }>, config: TaskStewardConfig): TaskStewardEffect[] {
  const byId = new Map(tasks.map(x => [x.taskId, x]))
  const out: TaskStewardEffect[] = []
  for (const id of t.taskIds) {
    const prereq = byId.get(id)
    if (!prereq || (prereq.status !== "done" && prereq.status !== "failed" && prereq.status !== "cancelled")) continue
    for (const dep of tasks) {
      if (!isOpen(dep) || !dep.blockedBy?.includes(id)) continue
      if (prereq.status === "done") {
        if (readiness(dep.blockedBy, x => byId.get(x)?.status) !== "ready") continue
        out.push(guarded(dep, config, "prereq-done", [id], b => ({ ...b, type: "unblock", reason: `prerequisite ${id} is done` })))
      } else {
        out.push(guarded(dep, config, "prereq-failed", [id], b => ({ ...b, type: "flag", reason: `prerequisite ${id} is ${prereq.status}` })))
      }
    }
  }
  return out
}

const newerFirst = (a: TaskRecord, b: TaskRecord): number =>
  Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.taskId.localeCompare(b.taskId)

function duplicates(tasks: readonly TaskRecord[], now: number, config: TaskStewardConfig): TaskStewardEffect[] {
  const out: TaskStewardEffect[] = []
  const open = tasks.filter(isOpen)
  const keyed = new Map<string, TaskRecord[]>()
  for (const task of open) {
    if (task.idempotencyKey === undefined) continue
    const k = `${task.boardId}\0${task.idempotencyKey}`
    keyed.set(k, [...(keyed.get(k) ?? []), task])
  }
  const cancelled = new Set<string>()
  for (const group of keyed.values()) {
    if (group.length < 2) continue
    const [oldest, ...rest] = group.sort(newerFirst)
    for (const task of rest) {
      cancelled.add(task.taskId)
      out.push(guarded(task, config, "duplicate-key", [oldest!.taskId], b => ({ ...b, type: "cancel-duplicate", rev: task.rev, duplicateOf: oldest!.taskId })))
    }
  }
  const same = new Map<string, TaskRecord[]>()
  for (const task of open) {
    if (cancelled.has(task.taskId) || !task.description?.trim()) continue
    const k = [task.boardId, task.createdBy, task.title.trim(), task.description.trim()].join("\0")
    same.set(k, [...(same.get(k) ?? []), task])
  }
  const untouched = (task: TaskRecord): boolean => now - Date.parse(task.updatedAt) >= STALE_DUPLICATE_MS
  for (const group of same.values()) {
    if (group.length < 2 || !group.every(untouched)) continue
    const [oldest, ...rest] = group.sort(newerFirst)
    for (const task of rest) {
      out.push(guarded(task, config, "duplicate-probable", [oldest!.taskId], b => ({ ...b, type: "flag", reason: `probable duplicate of ${oldest!.taskId}` })))
    }
  }
  return out
}

/** The effects one trigger asks for, over `tasks` (copies taken at decision time). */
export function decideTaskSteward(
  trigger: TaskStewardTrigger,
  tasks: readonly TaskRecord[],
  config: TaskStewardConfig,
  now: number,
): TaskStewardEffect[] {
  switch (trigger.kind) {
    case "pr-settled":
      return prSettled(tasks, trigger, config)
    case "session-ended":
      return sessionEnded(tasks, trigger, config)
    case "task-closed":
      return prerequisites(tasks, trigger, config)
    case "scan":
      return duplicates(tasks, now, config)
  }
}
