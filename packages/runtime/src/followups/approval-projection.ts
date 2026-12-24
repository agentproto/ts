/**
 * Projection of approvals into the ledger: every `pending` approval becomes a
 * wait with NO action from the requesting agent, even when it asked for its
 * request not to be announced (that changes how a wait is presented, never
 * whether it is recorded).
 *
 *   pending            -> wait opened (idempotent)
 *   approved           -> wait closed `answered`, act-on-yes commitment opened
 *   consumed           -> wait closed `answered`, that commitment closed `kept`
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
import { keepsTitleOff } from "../approvals/isolated-view.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import type { FollowupLedger } from "./ledger.js"
import type { FollowUp } from "./types.js"
import { actOnYesKey, normalizeAgentId } from "./ledger.js"
import { DEFAULT_TEST_ACT_ON_YES_MS, isTestApproval, testCardOwner } from "./test-channel.js"

export interface ApprovalProjectionOptions {
  ledger: FollowupLedger
  approvals: Pick<ApprovalsEngine, "get" | "list">
  sessionEvents: SessionEventBus
  /** Agent identity (label) of a session, or `undefined` when it carries
   *  none. Only the REQUESTING session decides the owner. */
  agentIdOfSession: (sessionId: string) => string | undefined
  /** The human a projected wait is addressed to. */
  principal?: string
  /** A yes opens, at once, a commitment for the owning agent: "act on this
   *  yes" within this many ms. `0` turns it off. Default 24 h. */
  actOnYesMs?: number
  /** The same delay for a card of the test channel (default 2 min: a test
   *  cannot wait a day). Only a test card ever uses it. */
  testActOnYesMs?: number
}

export const DEFAULT_ACT_ON_YES_MS = 24 * 60 * 60 * 1000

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

  const ownerOf = (record: ApprovalRecord): string | undefined => {
    const own = "sessionId" in record.requestedBy ? normalizeAgentId(opts.agentIdOfSession(record.requestedBy.sessionId)) : undefined
    // A test card may name its owner, only when its opener carries no identity.
    if (!own && isTestApproval(record)) return normalizeAgentId(testCardOwner(record))
    return own
  }

  const ensureWait = (record: ApprovalRecord): void => {
    const owner = ownerOf(record)
    ledger.openApprovalWait({
      approvalId: record.id,
      title: keepsTitleOff(record) ? `approval ${record.id}` : record.title,
      approvalKind: record.kind,
      requestedAt: record.requestedAt,
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
      ...(owner ? { owner } : {}),
      ...(opts.principal ? { principal: opts.principal } : {}),
      ...(record.originSessionId ? { originSessionId: record.originSessionId } : {}),
    })
  }

  const actOnYesMs = opts.actOnYesMs ?? DEFAULT_ACT_ON_YES_MS

  const openActOnYes = (wait: FollowUp, record: ApprovalRecord): void => {
    const delayMs = isTestApproval(record) ? (opts.testActOnYesMs ?? DEFAULT_TEST_ACT_ON_YES_MS) : actOnYesMs
    try {
      ledger.open(
        {
          kind: "commitment",
          owner: wait.owner as string,
          title: `Act on the yes to: ${keepsTitleOff(record) ? `approval ${record.id}` : record.title}`.slice(0, ledger.limits.titleMax),
          detail: `Approval ${record.id} (${record.kind}) was approved. Act on it, or close this saying why you did not.`,
          dedupeKey: actOnYesKey(record.id),
          links: [{ rel: "approval", ref: record.id }],
          due: { in: `PT${Math.max(1, Math.round(delayMs / 1000))}S` },
        },
        { kind: "host" },
      )
    } catch {
      // a failing commitment never undoes the recorded answer
    }
  }

  const sync = (approvalId: string): void => {
    const record = approvals.get(approvalId)
    if (!record) return
    switch (record.status) {
      case "pending":
        ensureWait(record)
        return
      case "consumed":
        // The yes was used: nothing is left to act on.
        ledger.closeFromSubject(approvalId, "answered", "approval consumed")
        ledger.keepActOnYes(approvalId)
        return
      case "approved": {
        // Only the call that actually closes the wait opens the commitment.
        const closed = ledger.closeFromSubject(approvalId, "answered", `approval ${record.status}`)
        if (closed?.owner && actOnYesMs > 0) openActOnYes(closed, record)
        return
      }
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
    // Lines written before their app was served on its own origin keep no title either.
    for (const record of approvals.list({})) if (keepsTitleOff(record)) ledger.neutralizeApprovalTitles(record.id)
    // Reading each pending one lets the engine flip an elapsed request first.
    for (const record of approvals.list({ status: "pending" })) sync(record.id)
    // Anything still open in the ledger is re-read against its approval.
    for (const wait of ledger.list({ kind: "wait" })) {
      if (wait.subject?.kind === "approval") sync(wait.subject.ref)
    }
    // An act-on-yes commitment whose approval was used is done.
    for (const c of ledger.list({ kind: "commitment" })) {
      const ref = c.links?.find(l => l.rel === "approval")?.ref
      if (c.openedBy === "host" && ref && c.dedupeKey === actOnYesKey(ref)) sync(ref)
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
