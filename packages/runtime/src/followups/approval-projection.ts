/**
 * Projection of approvals into the ledger: every `pending` approval becomes a
 * wait with NO action from the requesting agent, even when it asked for its
 * request not to be announced (that changes how a wait is presented, never
 * whether it is recorded).
 *
 *   pending            -> wait opened (idempotent)
 *   approved/consumed  -> wait closed `answered`
 *   denied             -> wait closed `declined`
 *   cancelled          -> wait closed `withdrawn`
 *   expired            -> wait stays OPEN, flagged unanswered, NO outcome:
 *                         silence is never an approval
 *
 * The approvals engine expires lazily and silently; the ledger arms its own
 * timer at the approval's expiry instant (`scheduler.ts`), which reads the
 * approval through `touchApproval` so the engine flips it and the wait is
 * marked here.
 *
 * `reconcile()` re-derives all of it from the engine's records, so a decision
 * or an expiry that happened while the daemon was down (or before this was
 * wired) is not missed.
 */

import type { ApprovalsEngine } from "../approvals/engine.js"
import type { ApprovalRecord } from "../approvals/types.js"
import type { SessionEventBus } from "../session-event-bus.js"
import type { FollowupLedger } from "./ledger.js"
import { normalizeAgentId } from "./ledger.js"

export interface ApprovalProjectionOptions {
  ledger: FollowupLedger
  approvals: Pick<ApprovalsEngine, "get" | "list">
  sessionEvents: SessionEventBus
  /** Agent identity (label) of a session, or `undefined` when it carries
   *  none. Only the REQUESTING session decides the owner. */
  agentIdOfSession: (sessionId: string) => string | undefined
  /** The human a projected wait is addressed to. */
  principal?: string
}

export interface ApprovalProjection {
  /** Make the ledger agree with the approvals engine, now. */
  reconcile(): void
  /** Read one approval (which makes the engine expire an elapsed one) and
   *  apply what it says. */
  sync(approvalId: string): void
  dispose(): void
}

export function wireApprovalProjection(opts: ApprovalProjectionOptions): ApprovalProjection {
  const { ledger, approvals, sessionEvents } = opts

  const ownerOf = (record: ApprovalRecord): string | undefined =>
    "sessionId" in record.requestedBy ? normalizeAgentId(opts.agentIdOfSession(record.requestedBy.sessionId)) : undefined

  const ensureWait = (record: ApprovalRecord): void => {
    const owner = ownerOf(record)
    ledger.openApprovalWait({
      approvalId: record.id,
      title: record.title,
      approvalKind: record.kind,
      requestedAt: record.requestedAt,
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
      ...(owner ? { owner } : {}),
      ...(opts.principal ? { principal: opts.principal } : {}),
      ...(record.originSessionId ? { originSessionId: record.originSessionId } : {}),
    })
  }

  const sync = (approvalId: string): void => {
    const record = approvals.get(approvalId)
    if (!record) return
    switch (record.status) {
      case "pending":
        ensureWait(record)
        return
      case "approved":
      case "consumed":
        ledger.closeFromSubject(approvalId, "answered", `approval ${record.status}`)
        return
      case "denied":
        ledger.closeFromSubject(approvalId, "declined", "approval denied")
        return
      case "cancelled":
        ledger.closeFromSubject(approvalId, "withdrawn", record.cancelReason ?? "approval cancelled by its requester")
        return
      case "expired":
        // Only an approval we already track: nothing is opened for a request
        // that was never seen pending.
        ledger.markSubjectUnanswered(approvalId)
        return
    }
  }

  const reconcile = (): void => {
    // Reading each pending one lets the engine flip an elapsed request first.
    for (const record of approvals.list({ status: "pending" })) sync(record.id)
    // Anything still open in the ledger is re-read against its approval.
    for (const wait of ledger.list({ kind: "wait" })) {
      if (wait.subject?.kind === "approval") sync(wait.subject.ref)
    }
  }

  const offs = [
    sessionEvents.on("approval:requested", ev => sync(ev.approvalId)),
    sessionEvents.on("approval:decided", ev => sync(ev.approvalId)),
    sessionEvents.on("approval:cancelled", ev => sync(ev.approvalId)),
    sessionEvents.on("approval:expired", ev => sync(ev.approvalId)),
    sessionEvents.on("approval:consumed", ev => sync(ev.approvalId)),
  ]

  return {
    reconcile,
    sync,
    dispose: () => {
      for (const off of offs) off()
    },
  }
}
