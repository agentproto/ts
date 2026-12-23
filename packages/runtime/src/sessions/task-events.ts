/**
 * Task-related session bus events. Re-exported from `event-bus.ts`.
 */

import type { TaskChange, TaskStatus } from "../orchestration/task-ledger.js"

/**
 * Emitted by the Task ledger (`task-ledger.ts`) whenever a task record
 * actually changed (created, claimed, status incl. a Tier-1 gate settling,
 * released, edited, held, unblocked). One event per accepted write, except
 * `bulk`: one per board per system batch, `taskIds` listing that board's
 * tasks (the task fields describe the first). `sessionId` is the
 * acting/affected session, if any. EventRing carries it via `onAny`.
 */
export interface TaskChangedEvent {
  type: "task:changed"
  taskId: string
  boardId: string
  change: TaskChange
  status: TaskStatus
  rev: number
  sessionId?: string
  actor?: "session" | "operator" | "system"; actorId?: string // always set by the ledger
  taskIds?: string[]
  ts: string
}

/**
 * Emitted when the PR sweep sees a pull request reach a final state
 * (`merged` or `closed`). `mergedAt` is the forge's merge time when known.
 * Emitted the first time this daemon run sees the verdict change to a final
 * state, after the tasks carrying the url were updated. It can repeat after a
 * daemon restart for a PR not linked to any task (nothing persists its verdict).
 */
export interface PrSettledEvent {
  type: "pr:settled"
  url: string
  state: "merged" | "closed"
  mergedAt?: string
  ts: string
}
