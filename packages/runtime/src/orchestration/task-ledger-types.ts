/**
 * Task ledger value types and pure helpers: evidence/closed-reason/hold
 * vocabularies, readiness, and the system-write contract.
 */

import type { TaskRecord, TaskStatus } from "./task-ledger.js"

/** What a `task:changed` event announces. */
export type TaskChange =
  | "created"
  | "claimed"
  | "status"
  | "released"
  | "edited"
  | "unblocked"
  | "flagged"
  | "bulk"

/** Where an `evidence` verification came from. */
export const TASK_EVIDENCE_SOURCES = ["pr-merged", "gate", "artifact"] as const
export type TaskEvidenceSource = (typeof TASK_EVIDENCE_SOURCES)[number]

/** Why a task was closed without being worked to completion. */
export const TASK_CLOSED_REASONS = [
  "stale",
  "lineage-ended",
  "duplicate",
  "pr-merged",
  "denied",
  "expired",
] as const
export type TaskClosedReason = (typeof TASK_CLOSED_REASONS)[number]

/** A task parked outside the status machine: it needs an answer or an
 *  external event. Not a status — a held task keeps its status, and system
 *  writes refuse it. */
export interface TaskHold {
  kind: "needs-input" | "external"
  reason: string
  since: string
}

/** Derived from `blockedBy` + the prerequisites' statuses; never stored. */
export type TaskReadiness = "ready" | "waiting" | "prereq-failed"

/** Re-checked at write time by `applySystem`. */
export interface TaskSystemExpect {
  /** A `blockedBy` entry that must still be present. */
  blockedBy?: string
  /** `meta.prUrl` that must still match. */
  prUrl?: string
}

export interface TaskSystemChange {
  status: "done" | "cancelled"
  /** Required when cancelling. */
  closedReason?: TaskClosedReason
}

/** A non-status system write: stamp `meta` keys and optionally release the owner. */
export interface TaskSystemNote {
  meta: Record<string, string>
  /** Drop the owner/claim; an `in_progress` task goes back to `pending`. */
  release?: string
  /** Move the task to another board. Like a mark: `rev` moves, `updatedAt` does not. Ignored with `release`. */
  moveToBoard?: string
}

export interface TaskSystemOptions {
  /** The rev read when the decision was taken. */
  rev: number
  expect?: TaskSystemExpect
  /** Required to move to `done`. */
  evidence?: { source: TaskEvidenceSource; ref: string }
  reason?: string
}

export type TaskSystemResult =
  | { ok: true; task: TaskRecord }
  | {
      ok: false
      stale: true
      reason:
        | "not-found"
        | "rev"
        | "not-open"
        | "human-owner"
        | "hold"
        | "link-missing"
    }
  | { ok: false; stale: false; error: string }

/** In-process only: never wired to a tool, route or app call. */
export interface TaskSystemWriter {
  applySystem(taskId: string, change: TaskSystemChange, opts: TaskSystemOptions): TaskSystemResult
  /** Same open/owner/hold/`rev` checks as `applySystem`; stamps `meta` and may release. Bumps `rev`. */
  applySystemNote(taskId: string, note: TaskSystemNote, opts: { rev: number }): TaskSystemResult
  /** Same checks per item; ONE aggregated `task:changed` (`change: "bulk"`) PER BOARD, listing that board's task ids. */
  applySystemBatch(
    items: ReadonlyArray<{ taskId: string; change: TaskSystemChange; opts: TaskSystemOptions }>,
  ): TaskSystemResult[]
}

const IN_PROGRESS_TARGETS: ReadonlySet<TaskStatus> = new Set([
  "pending",
  "done",
  "failed",
  "cancelled",
  "awaiting_approval",
])

/** Refusal text for an illegal status move: names the moves allowed from the
 *  current status, and for a pending task the claim/in_progress path to a
 *  target only reachable through in_progress. */
export function invalidTransitionMessage(
  from: TaskStatus,
  to: TaskStatus,
  allowed: readonly TaskStatus[],
): string {
  const next = allowed.length > 0 ? allowed.join(", ") : "none (terminal status)"
  const hint =
    from === "pending" && to !== "pending" && IN_PROGRESS_TARGETS.has(to)
      ? ` A task must be claimed first (task_claim, or task_update status in_progress), then moved from in_progress to ${to}.`
      : ""
  return `invalid transition ${from} → ${to}: allowed from ${from}: ${next}.${hint}`
}

/** Readiness of a task from its `blockedBy` and the prerequisites' statuses:
 *  a cancelled prerequisite → `prereq-failed`; any other not-done one (open,
 *  failed or unknown) → `waiting`; else `ready`. */
export function readiness(
  blockedBy: readonly string[] | undefined,
  statusOf: (taskId: string) => TaskStatus | undefined,
): TaskReadiness {
  let waiting = false
  for (const id of blockedBy ?? []) {
    const status = statusOf(id)
    if (status === "cancelled") return "prereq-failed"
    if (status !== "done") waiting = true
  }
  return waiting ? "waiting" : "ready"
}

