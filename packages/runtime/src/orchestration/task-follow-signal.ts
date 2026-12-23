/**
 * The follow signal of a task bus event (`task:changed`, `task:digest`).
 * Kept out of `session-follow.ts` (frozen): the follow only calls it.
 */

import type { TaskChangedEvent, TaskDigestEvent } from "../sessions/task-events.js"
import { TASK_STEWARD_ACTOR_ID } from "./task-steward-rules.js"

/** The task-board part of a follow `Signal` (the follow adds the envelope). */
export interface TaskFollowSignal {
  sessionId: string
  event: "task-changed" | "task-digest"
  awaitingInput: false
  empty: false
  ts: string
  boardId: string
  taskId?: string
  detail: string
  key: string
}

export function taskSignalOf(ev: TaskChangedEvent | TaskDigestEvent): TaskFollowSignal | undefined {
  if (ev.type === "task:digest") {
    const parts = [`closed ${ev.closed.length}`, `flagged ${ev.flagged.length}`, `unblocked ${ev.unblocked.length}`]
    return {
      sessionId: "", event: "task-digest", awaitingInput: false, empty: false, ts: ev.ts,
      boardId: ev.boardId, detail: parts.join(", "), key: `${ev.boardId}:digest:${ev.ts}`,
    }
  }
  // A pure field edit is not worth a wake; the steward's writes arrive in its digest instead.
  if (ev.change === "edited" || ev.actorId === TASK_STEWARD_ACTOR_ID) return undefined
  // A bulk event names up to 5 of its board's tasks in `taskId`.
  const ids = ev.change === "bulk" ? (ev.taskIds ?? [ev.taskId]) : undefined
  return {
    sessionId: ev.sessionId ?? "", event: "task-changed", awaitingInput: false, empty: false, ts: ev.ts,
    boardId: ev.boardId,
    taskId: ids ? ids.slice(0, 5).join(",") + (ids.length > 5 ? ",…" : "") : ev.taskId,
    detail: ids ? `bulk (${ids.length} tasks) → ${ev.status}` : `${ev.change} → ${ev.status}`,
    key: ids ? `${ev.boardId}:bulk:${ev.ts}` : `${ev.boardId}:${ev.taskId}`,
  }
}
