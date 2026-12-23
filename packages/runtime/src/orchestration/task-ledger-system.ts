/**
 * The task ledger's internal write path (`applySystem` / `applySystemBatch`).
 * Built by `createTaskLedger` over its own state and handed back on the
 * ledger object for in-process injection only: no tool, route or app call
 * is wired to it, and the acting id is fixed at construction.
 */

import type { TaskClosedReason, TaskRecord, TaskStatus } from "./task-ledger.js"
import { readiness } from "./task-ledger-types.js"
import type {
  TaskSystemChange,
  TaskSystemOptions,
  TaskSystemResult,
  TaskSystemWriter,
} from "./task-ledger-types.js"

export function createSystemWriter(deps: {
  tasks: Map<string, TaskRecord>
  actorId: string
  touch(task: TaskRecord): void
  setMeta(task: TaskRecord, key: string, value: string): void
  setClosedReason(task: TaskRecord, reason: TaskClosedReason): void
  /** Drop owner and claim, stamp why/when; returns the former owner. */
  markReleased(task: TaskRecord, reason: string): string | undefined
  /** `taskIds` is set for one aggregated bulk event (one board). */
  emit(task: TaskRecord, change: "status" | "bulk" | "unblocked" | "released" | "flagged", taskIds?: string[]): void
  persist(): void
}): TaskSystemWriter & { announceUnblocked(prev: ReadonlyMap<string, TaskStatus>): void } {
  const { tasks, actorId } = deps

  /** `prev` maps each task that JUST reached done to its status before. A
   *  dependent is announced once, only on a real waiting → ready move: not
   *  ready before (those prerequisites at their previous status), ready now. */
  const announceUnblocked = (prev: ReadonlyMap<string, TaskStatus>): void => {
    for (const dep of tasks.values()) {
      if (dep.status === "done" || dep.status === "failed" || dep.status === "cancelled" || !dep.blockedBy?.some(id => prev.has(id))) continue
      const before = readiness(dep.blockedBy, id => prev.get(id) ?? tasks.get(id)?.status)
      if (before !== "ready" && readiness(dep.blockedBy, id => tasks.get(id)?.status) === "ready") deps.emit(dep, "unblocked")
    }
  }

  /** Validate one write against the CURRENT record, mutating nothing. */
  const check = (
    taskId: string,
    change: TaskSystemChange | undefined,
    o: Pick<TaskSystemOptions, "rev"> & Partial<TaskSystemOptions>,
  ): TaskSystemResult | TaskRecord => {
    const task = tasks.get(taskId)
    if (!task) return { ok: false, stale: true, reason: "not-found" }
    if (change?.status === "done" && !o.evidence) {
      return { ok: false, stale: false, error: "a system close to done requires evidence" }
    }
    if (change?.status === "cancelled" && !change.closedReason) {
      return { ok: false, stale: false, error: "a system cancel requires a closedReason" }
    }
    if (o.rev !== task.rev) return { ok: false, stale: true, reason: "rev" }
    if (task.status !== "pending" && task.status !== "in_progress") {
      return { ok: false, stale: true, reason: "not-open" }
    }
    if (task.owner === "human") return { ok: false, stale: true, reason: "human-owner" }
    if (task.hold) return { ok: false, stale: true, reason: "hold" }
    if (o.expect?.blockedBy && !task.blockedBy?.includes(o.expect.blockedBy)) {
      return { ok: false, stale: true, reason: "link-missing" }
    }
    if (o.expect?.prUrl && task.meta?.prUrl !== o.expect.prUrl) {
      return { ok: false, stale: true, reason: "link-missing" }
    }
    return task
  }

  const commit = (task: TaskRecord, change: TaskSystemChange, o: TaskSystemOptions): void => {
    const now = new Date().toISOString()
    if (change.status === "done" && o.evidence) {
      task.verification = {
        kind: "evidence",
        source: o.evidence.source,
        ref: o.evidence.ref,
        by: actorId,
        ts: now,
      }
    }
    if (change.closedReason) deps.setClosedReason(task, change.closedReason)
    if (o.reason) deps.setMeta(task, "systemReason", o.reason)
    task.status = change.status
    task.closedAt = now
    deps.touch(task)
  }

  return {
    announceUnblocked,
    applySystemNote(taskId, note, o) {
      const checked = check(taskId, undefined, o)
      if (!("taskId" in checked)) return checked
      for (const [key, value] of Object.entries(note.meta)) deps.setMeta(checked, key, value)
      if (note.release !== undefined && checked.owner !== undefined) {
        deps.markReleased(checked, note.release)
        if (checked.status === "in_progress") checked.status = "pending"
        deps.touch(checked)
        deps.emit(checked, "released")
      } else {
        if (note.moveToBoard) checked.boardId = note.moveToBoard
        // A mark, not a movement of the work: `rev` is the version so it moves, `updatedAt` (the last real movement) stays.
        checked.rev++
        deps.emit(checked, "flagged")
      }
      deps.persist()
      return { ok: true, task: checked }
    },
    applySystem(taskId, change, o) {
      const checked = check(taskId, change, o)
      if (!("taskId" in checked)) return checked
      const was = checked.status
      commit(checked, change, o)
      deps.emit(checked, "status")
      if (change.status === "done") announceUnblocked(new Map([[taskId, was]]))
      deps.persist()
      return { ok: true, task: checked }
    },
    applySystemBatch(items) {
      const applied: TaskRecord[] = []
      const was = new Map<string, TaskStatus>()
      const results = items.map(({ taskId, change, opts }): TaskSystemResult => {
        const checked = check(taskId, change, opts)
        if (!("taskId" in checked)) return checked
        if (change.status === "done") was.set(taskId, checked.status)
        commit(checked, change, opts)
        applied.push(checked)
        return { ok: true, task: checked }
      })
      // One aggregated event per board; taskId/status/rev describe the first
      // task of that board, readers use `taskIds`.
      const byBoard = new Map<string, TaskRecord[]>()
      for (const t of applied) byBoard.set(t.boardId, [...(byBoard.get(t.boardId) ?? []), t])
      for (const group of byBoard.values()) {
        deps.emit(group[0]!, "bulk", group.map(t => t.taskId))
      }
      if (was.size > 0) announceUnblocked(was)
      if (applied.length > 0) deps.persist()
      return results
    },
  }
}
