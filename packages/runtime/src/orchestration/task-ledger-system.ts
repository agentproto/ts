/**
 * The task ledger's internal write path (`applySystem` / `applySystemBatch`).
 * Built by `createTaskLedger` over its own state and handed back on the
 * ledger object for in-process injection only: no tool, route or app call
 * is wired to it, and the acting id is fixed at construction.
 */

import type { TaskClosedReason, TaskRecord } from "./task-ledger.js"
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
  /** `taskIds` is set for one aggregated bulk event. */
  emit(task: TaskRecord, taskIds?: string[]): void
  persist(): void
}): TaskSystemWriter {
  const { tasks, actorId } = deps

  /** Validate one write against the CURRENT record, mutating nothing. */
  const check = (
    taskId: string,
    change: TaskSystemChange,
    o: TaskSystemOptions,
  ): TaskSystemResult | TaskRecord => {
    const task = tasks.get(taskId)
    if (!task) return { ok: false, stale: true, reason: "not-found" }
    if (change.status === "done" && !o.evidence) {
      return { ok: false, stale: false, error: "a system close to done requires evidence" }
    }
    if (change.status === "cancelled" && !change.closedReason) {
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
    applySystem(taskId, change, o) {
      const checked = check(taskId, change, o)
      if (!("taskId" in checked)) return checked
      commit(checked, change, o)
      deps.emit(checked)
      deps.persist()
      return { ok: true, task: checked }
    },
    applySystemBatch(items) {
      const applied: TaskRecord[] = []
      const results = items.map(({ taskId, change, opts }): TaskSystemResult => {
        const checked = check(taskId, change, opts)
        if (!("taskId" in checked)) return checked
        commit(checked, change, opts)
        applied.push(checked)
        return { ok: true, task: checked }
      })
      const first = applied[0]
      if (first) {
        // taskId/boardId/status/rev describe the first task; readers use `taskIds`.
        const sameBoard = applied.every(t => t.boardId === first.boardId)
        deps.emit(
          sameBoard ? first : { ...first, boardId: "*" },
          applied.map(t => t.taskId),
        )
        deps.persist()
      }
      return results
    },
  }
}
