/**
 * `approval_wait` as a wait adapter (docs/design/tool-call-detach.md, 5.2).
 *
 * At the detach threshold the blocking `engine.wait` is released and the call
 * becomes a subscription: the session joins the pending approval as a late
 * wake target (`engine.addLateWake`, persisted on the record) and the job is
 * kept in a process-level table. When the approval reaches a terminal state
 * the wake (`wake.ts`) settles the job through {@link settleApprovalWaitJobs}
 * and skips the older notice for that session: one prompt, the job report.
 *
 * The job does not survive a daemon restart (the boot sweep reports it
 * `host-restart`); the persisted late target does, and then delivers a plain
 * notice by the older path. Waiting again after a restart replaces the target
 * of the session, so there is never more than one per session.
 */

import type { ToolJobHandle, WaitDetachAdapter } from "../tool-jobs/wait-adapters.js"
import type { ApprovalsEngine } from "./engine.js"
import type { ApprovalRecord } from "./types.js"

interface OpenWaitJob {
  approvalId: string
  job: ToolJobHandle
  /** What `approval_wait` returns for the final record. */
  result: (record: ApprovalRecord | undefined) => unknown
  /** Settled by the wake: the entry stays until `unsubscribe`, which still has to clear the target. */
  settled?: true
}

// Module scope on purpose: the daemon builds one MCP server per connection and
// the wake that settles these jobs is wired once.
const openJobs = new Map<string, OpenWaitJob>()

/**
 * Settle every open detached `approval_wait` job on `record`, which just
 * reached a terminal state. Returns the sessions whose job was settled: they
 * get the job report and no other prompt.
 */
export function settleApprovalWaitJobs(record: ApprovalRecord, reread?: (id: string) => ApprovalRecord | undefined): Set<string> {
  const settled = new Set<string>()
  for (const open of [...openJobs.values()]) {
    if (open.approvalId !== record.id || open.settled) continue
    open.settled = true
    // Re-read: what the delivery recorded just before the settlement (`resumption`) is part of the report.
    open.job.settle(open.result(reread?.(record.id) ?? record))
    settled.add(open.job.callerSessionId)
  }
  return settled
}

/** The sessions with a detached `approval_wait` job still open on `approvalId`. */
export function openApprovalWaitSessions(approvalId: string): Set<string> {
  const sessions = new Set<string>()
  for (const open of openJobs.values()) if (open.approvalId === approvalId && !open.settled) sessions.add(open.job.callerSessionId)
  return sessions
}

/**
 * The decision of `approvalId` failed after the record changed (its signing or audit write threw):
 * no terminal event will come, so every open detached wait on it ends as failed.
 */
export function failApprovalWaitJobs(approvalId: string, error: unknown): void {
  for (const open of [...openJobs.values()]) {
    if (open.approvalId !== approvalId || open.settled) continue
    open.settled = true
    open.job.fail(error)
  }
}

const watched = new WeakSet<ApprovalsEngine>()

export interface ApprovalWaitArgs {
  id: string
}

/**
 * The adapter of `approval_wait`. `result` shapes a record the way the tool
 * returns it when it does not detach.
 */
export function createApprovalWaitAdapter(
  engine: ApprovalsEngine,
  result: (record: ApprovalRecord | undefined) => unknown,
): WaitDetachAdapter<ApprovalWaitArgs> {
  if (!watched.has(engine)) {
    watched.add(engine)
    engine.onFinishError(failApprovalWaitJobs)
  }
  return {
    async subscribe(args, job) {
      // Armed synchronously: no await before the target and the job are in place.
      const current = engine.get(args.id)
      if (!current || current.status !== "pending") {
        job.settle(result(current))
        return
      }
      openJobs.set(job.jobId, { approvalId: args.id, job, result })
      if (!engine.addLateWake(args.id, { sessionId: job.callerSessionId, jobId: job.jobId })) {
        openJobs.delete(job.jobId)
        job.settle(result(engine.get(args.id)))
      }
    },
    // The caller's row was superseded: the persisted late target follows it, or the wake would find a dead row.
    retarget(job) {
      const open = openJobs.get(job.jobId)
      if (!open || open.settled) return
      try {
        // Atomic: the old target stays unless the new one is accepted. When the record is no longer
        // pending the terminal wake is coming (or ran): it settles this job through `openJobs`, the report
        // is the one prompt, and the old target, which resolves to the same successor, is deduplicated
        // against it by the wake. Nothing is removed here, so a prompt can never be lost.
        engine.moveLateWake(open.approvalId, job.jobId, job.callerSessionId)
      } catch {
        // The job settles through `openJobs` anyway; only the plain notice target is lost.
      }
    },
    async unsubscribe(job) {
      const open = openJobs.get(job.jobId)
      if (!open) return
      openJobs.delete(job.jobId)
      try {
        engine.removeLateWake(open.approvalId, job.jobId)
      } catch {
        // The record is the source of truth; a failed cleanup only leaves a plain notice target.
      }
    },
  }
}
