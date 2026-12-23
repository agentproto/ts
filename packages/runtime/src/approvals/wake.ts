/**
 * Approval wake: when an approval reaches a terminal state (decided, expired or
 * cancelled) and named a wake target
 * (`ApprovalRecord.wake`, or a late one added by a detached `approval_wait`), re-prompt that session, or the newest live session
 * carrying that agent label, instead of leaving the requester to poll.
 *
 * The target is resolved at decision time, like a cron's `agent` target: a
 * session that was relaunched since the request is reached through its
 * successor chain or its label. A busy target gets the notice queued as its own
 * turn (never an interrupt). No live target means no-op: the approval record
 * stays the source of truth.
 */

import type { SessionDescriptor } from "../sessions/types.js"
import { createSessionMessage, type SessionMessage } from "../messaging/session-message.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import { agentIdentityOf } from "../agent-identity.js"
import { isRetired, resolveSuccessor } from "../automation/session-retirement.js"
import type { ApprovalRecord } from "./types.js"
import { settleApprovalWaitJobs } from "./wait-adapter.js"
import { APPROVAL_DELEGATED_CANCEL_REASON } from "./engine.js"

export interface ApprovalWakeRegistry {
  get(id: string): SessionDescriptor | undefined
  list(opts?: { includeArchived?: boolean }): SessionDescriptor[]
  sendMessage(msg: SessionMessage, opts?: { source?: string; origin?: string }): Promise<unknown>
}

const isLive = (d: SessionDescriptor | undefined): boolean =>
  !!d && !isRetired(d) && (d.status === "running" || d.status === "starting")

function newestLiveWithLabel(registry: ApprovalWakeRegistry, label: string): SessionDescriptor | undefined {
  // An agent is its operator-assigned label on a root session; the mutable
  // `label` any session can pick for itself never matches.
  const want = label.trim().toLowerCase()
  if (!want) return undefined
  return registry
    .list({ includeArchived: true })
    .filter(d => isLive(d) && agentIdentityOf(d) === want)
    .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || b.id.localeCompare(a.id))[0]
}

export function resolveWakeTarget(
  registry: ApprovalWakeRegistry,
  wake: NonNullable<ApprovalRecord["wake"]>,
): SessionDescriptor | undefined {
  if (wake.agent) {
    const byLabel = newestLiveWithLabel(registry, wake.agent)
    if (byLabel) return byLabel
  }
  if (!wake.sessionId) return undefined
  const own = registry.get(wake.sessionId)
  if (own && isLive(own)) return own
  const successorId = resolveSuccessor(id => registry.get(id), wake.sessionId)
  const successor = successorId ? registry.get(successorId) : undefined
  if (successor && isLive(successor)) return successor
  const identity = agentIdentityOf(own)
  return identity ? newestLiveWithLabel(registry, identity) : undefined
}

/**
 * `recordDelegatedAnswer` withdraws the approvals linked to a harness permission or a parked
 * workflow step an orchestrator (or the operator) just answered. The request WAS answered, and the
 * session it came from learns the answer by its own path (the permission answer, the workflow
 * resuming), so the cancel is not news for the requester's `wake`: no plain notice for it. A
 * session that joined through `approval_wait` and has no open job is told what happened.
 */
const isDelegatedCancel = (record: ApprovalRecord): boolean =>
  record.status === "cancelled" && record.cancelReason === APPROVAL_DELEGATED_CANCEL_REASON

/** The notice text of a terminal approval, in the same style for every outcome. */
function noticeText(record: ApprovalRecord): string {
  const tail = `${record.title}. Relis son état (kind ${record.kind}) et poursuis.`
  if (record.status === "expired") return `[Approbation ${record.id} expirée sans décision] ${tail}`
  if (isDelegatedCancel(record)) return `[Approbation ${record.id} annulée : la demande a été traitée par une réponse déléguée] ${tail}`
  if (record.status === "cancelled") return `[Approbation ${record.id} annulée] ${tail}`
  const verdict = record.decision?.decision === "approved" ? "approved" : "refused"
  return `[Approbation ${record.id} décidée : ${verdict}] ${tail}`
}

export function wireApprovalWake(opts: {
  registry: ApprovalWakeRegistry
  sessionEvents: SessionEventBus
  getApproval: (id: string) => ApprovalRecord | undefined
}): () => void {
  const { registry, sessionEvents, getApproval } = opts

  /**
   * One terminal event: the targets are `wake` plus the late targets, resolved
   * to live sessions and deduplicated, so a session gets one prompt. A session
   * whose detached `approval_wait` job is open settles it and gets no notice.
   */
  const onTerminal = (approvalId: string): void => {
    const record = getApproval(approvalId)
    if (!record || record.status === "pending") return
    const reported = settleApprovalWaitJobs(record)
    const targets = new Map<string, SessionDescriptor>()
    const add = (wake: NonNullable<ApprovalRecord["wake"]>): void => {
      const target = resolveWakeTarget(registry, wake)
      if (target) targets.set(target.id, target)
    }
    // The requester that cancels its own approval is not told about its own act.
    if (record.wake && !(record.status === "cancelled" && record.cancelledByRequester) && !isDelegatedCancel(record)) add(record.wake)
    for (const late of record.lateWake ?? []) {
      if (reported.has(late.sessionId)) continue
      if (record.status === "cancelled" && record.cancelledByRequester && late.sessionId === requesterSession(record)) continue
      add({ sessionId: late.sessionId })
    }
    for (const id of reported) targets.delete(id)
    const text = noticeText(record)
    for (const target of targets.values()) {
      if (target.promptQueue?.some(p => p.message === text)) continue
      const provenance = `approval:${record.id}`
      void registry
        .sendMessage(
          createSessionMessage({
            to: target.id,
            from: { relation: "system" },
            text,
            kind: "notice",
            urgency: "next-turn",
          }),
          { source: provenance, origin: provenance },
        )
        .catch(() => {})
    }
  }

  const offs = [
    sessionEvents.on("approval:decided", ev => onTerminal(ev.approvalId)),
    sessionEvents.on("approval:expired", ev => onTerminal(ev.approvalId)),
    sessionEvents.on("approval:cancelled", ev => onTerminal(ev.approvalId)),
  ]
  return () => {
    for (const off of offs) off()
  }
}

const requesterSession = (record: ApprovalRecord): string | undefined =>
  "sessionId" in record.requestedBy ? record.requestedBy.sessionId : undefined
