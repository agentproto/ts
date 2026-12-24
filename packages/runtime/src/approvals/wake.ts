/**
 * Approval wake: when an approval reaches a terminal state (decided, expired or
 * cancelled) and named a wake target (`ApprovalRecord.wake`, or a late one added
 * by a detached `approval_wait`), re-prompt that session instead of leaving the
 * requester to poll.
 *
 * The target is the session that asked, or its continuation proven by the
 * daemon (`resolveWakeTarget`); never another session found by label. A silent
 * Desktop conversation (its inbox still open) is reachable. A busy target gets
 * the notice queued as its own turn (never an interrupt). No reachable target
 * is logged, and the approval record stays the source of truth. A send that
 * fails or is refused is logged, never dropped.
 */

import type { SessionDescriptor } from "../sessions/types.js"
import { createSessionMessage, type SessionMessage } from "../messaging/session-message.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import { isExternalInboxOpen, isRetired, resolveSuccessor } from "../automation/session-retirement.js"
import type { ApprovalLateWakeTarget, ApprovalRecord } from "./types.js"
import { settleApprovalWaitJobs } from "./wait-adapter.js"
import { approvalNoticeText as noticeText, isDelegatedCancel } from "./resumption/notice.js"

export interface ApprovalWakeRegistry {
  get(id: string): SessionDescriptor | undefined
  list(opts?: { includeArchived?: boolean }): SessionDescriptor[]
  sendMessage(msg: SessionMessage, opts?: { source?: string; origin?: string }): Promise<unknown>
}

const isLive = (d: SessionDescriptor | undefined): boolean =>
  !!d && !isRetired(d) && (d.status === "running" || d.status === "starting" || isExternalInboxOpen(d))

/** A session that is not running but may be revived in place by the daemon: not retired (so no deliberate
 *  end, no archive, no successor), not an external row (no process to restart; its inbox is the way in). */
const isRevivable = (d: SessionDescriptor | undefined): boolean =>
  !!d && !isRetired(d) && !isLive(d) && d.kind !== "external" && (d.status === "exited" || d.status === "error" || d.status === "killed")

/**
 * The conversation that must hear the answer: the session that asked, or its continuation the daemon
 * proved (`continuedTo` chain). A search by label is never a fallback: another conversation of the
 * same agent is not the one that asked. `wake.agent`, kept on older records, is not read.
 */
export function resolveWakeTarget(
  registry: ApprovalWakeRegistry,
  wake: NonNullable<ApprovalRecord["wake"]>,
): SessionDescriptor | undefined {
  if (!wake.sessionId) return undefined
  const own = registry.get(wake.sessionId)
  if (own && isLive(own)) return own
  const successorId = resolveSuccessor(id => registry.get(id), wake.sessionId)
  const successor = successorId ? registry.get(successorId) : undefined
  return successor && isLive(successor) ? successor : undefined
}

/**
 * Same proof as {@link resolveWakeTarget}, extended to a conversation that stopped but can resume in
 * place (a daemon restart leaves many so): the row asked, or the head of its proven successor chain,
 * not retired, not live. `revive` says it must be restarted before it can hear the notice. A retired
 * row with no successor (archived, closed on purpose) resolves to nothing: it is never revived.
 */
export function resolveWakeCandidate(
  registry: ApprovalWakeRegistry,
  wake: NonNullable<ApprovalRecord["wake"]>,
): { session: SessionDescriptor; revive: boolean } | undefined {
  const live = resolveWakeTarget(registry, wake)
  if (live) return { session: live, revive: false }
  if (!wake.sessionId) return undefined
  const own = registry.get(wake.sessionId)
  const headId = own && isRetired(own) ? resolveSuccessor(id => registry.get(id), wake.sessionId) : wake.sessionId
  const head = headId ? registry.get(headId) : undefined
  return head && isRevivable(head) ? { session: head, revive: true } : undefined
}

/**
 * `recordDelegatedAnswer` withdraws the approvals linked to a harness permission or a parked
 * workflow step an orchestrator (or the operator) just answered. The request WAS answered, and the
 * session it came from learns the answer by its own path (the permission answer, the workflow
 * resuming), so the cancel is not news for the requester's `wake`: no plain notice for it. A
 * session that joined through `approval_wait` and has no open job is told what happened. Read from
 * the field only `recordDelegatedAnswer` sets, never from the free-text cancel reason.
 */
export function wireApprovalWake(opts: {
  registry: ApprovalWakeRegistry
  sessionEvents: SessionEventBus
  getApproval: (id: string) => ApprovalRecord | undefined
  /** The late targets of a record (`engine.getLateWake`); the engine's reads leave them out. */
  getLateWake?: (id: string) => readonly ApprovalLateWakeTarget[]
  /** Restarts a stopped, not retired session in place and returns the id that now runs (the follow delivery's hook). */
  restartSession?: (sessionId: string) => Promise<string>
  /** Where a notice that could not be sent is reported. Default: the daemon's warning log. */
  log?: (line: string) => void
}): () => void {
  const { registry, sessionEvents, getApproval, getLateWake } = opts
  const log = opts.log ?? ((line: string) => console.warn(line))

  /**
   * One terminal event: the targets are `wake` plus the late targets, resolved
   * to live sessions and deduplicated, so a session gets one prompt. A session
   * whose detached `approval_wait` job is open settles it and gets no notice.
   */
  const onTerminal = (approvalId: string): void => {
    const record = getApproval(approvalId)
    if (!record || record.status === "pending") return
    const reported = settleApprovalWaitJobs(record)
    const targets = new Map<string, { target: SessionDescriptor; late: boolean; revive: boolean }>()
    const add = (wake: NonNullable<ApprovalRecord["wake"]>, late: boolean): void => {
      const found = resolveWakeCandidate(registry, wake)
      const target = found && (!found.revive || opts.restartSession) ? found.session : undefined
      if (!target) log(`[approval-wake] ${record.id}: no reachable conversation for ${wake.sessionId ?? "an unproven target"}; nothing sent`)
      // A session is not told about its own act: the one that cancelled its own request.
      if (!target || (record.cancelledBySession !== undefined && (target.id === record.cancelledBySession || wake.sessionId === record.cancelledBySession))) return
      if (!targets.has(target.id)) targets.set(target.id, { target, late, revive: found!.revive })
    }
    if (record.wake && !isDelegatedCancel(record)) add(record.wake, false)
    for (const late of getLateWake?.(approvalId) ?? []) {
      if (reported.has(late.sessionId)) continue
      add({ sessionId: late.sessionId }, true)
    }
    for (const id of reported) targets.delete(id)
    for (const { target, late, revive } of targets.values()) {
      const text = noticeText(record, !late)
      if (target.promptQueue?.some(p => p.message === text)) continue
      const provenance = `approval:${record.id}`
      const send = async (): Promise<void> => {
        // Revived in place, same conversation; a failure to restart is reported, not turned into another target.
        const to = revive ? await opts.restartSession!(target.id) : target.id
        const result = await registry.sendMessage(
          createSessionMessage({ to, from: { relation: "system" }, text, kind: "notice", urgency: "next-turn" }),
          { source: provenance, origin: provenance },
        )
        const refused = (result as { refused?: unknown } | undefined)?.refused
        if (refused !== undefined) log(`[approval-wake] notice for ${record.id} to ${to} refused: ${String(refused)}`)
      }
      void send().catch((err: unknown) => {
        log(`[approval-wake] notice for ${record.id} to ${target.id} not sent: ${err instanceof Error ? err.message : String(err)}`)
      })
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
