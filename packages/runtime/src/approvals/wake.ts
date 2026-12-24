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
import { openApprovalWaitSessions, settleApprovalWaitJobs } from "./wait-adapter.js"
import type { ContinuityRestartDeps } from "./resumption/continuity-restart.js"
import { createResumptionDelivery, type DeliveryEngine, type ResumptionDelivery } from "./resumption/delivery.js"
import { installResumption } from "./resumption/installed.js"
import { hasRevivableEnd } from "./resumption/revivable.js"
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
  !!d && !isRetired(d) && !isLive(d) && d.kind !== "external" && hasRevivableEnd(d) && (d.status === "exited" || d.status === "error" || d.status === "killed")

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

export function wireApprovalWake(opts: {
  registry: ApprovalWakeRegistry
  sessionEvents: SessionEventBus
  getApproval: (id: string) => ApprovalRecord | undefined
  /** The late targets of a record (`engine.getLateWake`); the engine's reads leave them out. */
  getLateWake?: (id: string) => readonly ApprovalLateWakeTarget[]
  /** Restarts a stopped, not retired session and returns the id that now runs THE SAME conversation: it throws
   *  rather than return a blank one (`reviveWithContinuity`). */
  restartSession?: (sessionId: string) => Promise<string>
  /** What the daemon's own revival needs (`reviveWithContinuity`); used when no `restartSession` is given. Loaded on first use. */
  revive?: ContinuityRestartDeps
  /** The engine's proof that a decision came from the declared owner; the notice then says "the owner". */
  isOwner?: (channel: string, actorId: string | undefined) => boolean
  /** Where a notice that could not be sent is reported. Default: the daemon's warning log. */
  log?: (line: string) => void
  /**
   * Durable delivery for the requests that carry a `resume` contract: the answer is written to disk before the
   * first send, replayed after a restart, and tracked as decided / delivered / resumed (`resumption/delivery.ts`).
   * Without it, those requests fall back to the one-shot notice. A record without `resume` never uses it.
   */
  resumption?: {
    engine: DeliveryEngine
    holdMs?: number
    retry?: { baseMs: number; maxMs: number; maxAttempts: number }
    sweepGapMs?: number
    /** Delay before the start-up replay. Default 3 s: the registry is loaded and the daemon settled. */
    sweepDelayMs?: number
  }
}): () => void {
  const { registry, sessionEvents, getApproval, getLateWake } = opts
  const log = opts.log ?? ((line: string) => console.warn(line))
  const restartOnce: ((id: string) => Promise<string>) | undefined =
    opts.restartSession ??
    (opts.revive
      ? async id => (await import("./resumption/continuity-restart.js")).reviveWithContinuity(opts.revive!, id)
      : undefined)
  // Two approvals ending together for the same stopped conversation share one revival, never two restarts.
  const revivals = new Map<string, Promise<string>>()
  const restartSession: ((id: string) => Promise<string>) | undefined = restartOnce
    ? id => {
        const pending = revivals.get(id)
        if (pending) return pending
        const started = restartOnce(id).finally(() => revivals.delete(id))
        revivals.set(id, started)
        return started
      }
    : undefined

  const delivery: ResumptionDelivery | undefined = opts.resumption
    ? createResumptionDelivery({
        engine: opts.resumption.engine,
        registry,
        sessionEvents,
        resolveTarget: originId => resolveWakeCandidate(registry, { sessionId: originId }),
        ...(restartSession ? { restartSession } : {}),
        ...(opts.revive
          ? { continuityRefusal: async (desc: SessionDescriptor) => (await import("./resumption/continuity-restart.js")).continuityRefusal(desc) }
          : {}),
        notice: { ...(opts.isOwner ? { isOwner: opts.isOwner } : {}) },
        log,
        sameConversation: (a, b) => sameConversation(a, b),
        ...(opts.resumption.holdMs !== undefined ? { holdMs: opts.resumption.holdMs } : {}),
        ...(opts.resumption.retry ? { retry: opts.resumption.retry } : {}),
        ...(opts.resumption.sweepGapMs !== undefined ? { sweepGapMs: opts.resumption.sweepGapMs } : {}),
      })
    : undefined
  installResumption(delivery)
  // Start-up replay: what a restart left undone (a decision with no delivery written, a delivery not yet accepted).
  const sweepTimer = delivery
    ? setTimeout(() => void delivery.sweep().catch((err: unknown) => log(`[approval-wake] replay failed: ${err instanceof Error ? err.message : String(err)}`)), opts.resumption!.sweepDelayMs ?? 3_000)
    : undefined
  sweepTimer?.unref?.()
  /** Both ids lead to the same conversation: the durable delivery of the origin already covers a late target on it. */
  const sameConversation = (a: string, b: string): boolean =>
    a === b || (() => {
      const x = resolveWakeCandidate(registry, { sessionId: a })
      const y = resolveWakeCandidate(registry, { sessionId: b })
      return x !== undefined && y !== undefined && x.session.id === y.session.id
    })()

  /**
   * One terminal event: the targets are `wake` plus the late targets, resolved
   * to live sessions and deduplicated, so a session gets one prompt. A session
   * whose detached `approval_wait` job is open settles it and gets no notice.
   */
  const onTerminal = (approvalId: string): void => {
    const record = getApproval(approvalId)
    if (!record || record.status === "pending") return
    // The conversation that asked goes through the durable delivery when the record carries its contract. It
    // runs BEFORE the jobs are settled, so the report of a detached wait shows the state it just recorded.
    const origin = delivery && record.resume ? record.resume.origin.sessionId : undefined
    if (delivery && origin !== undefined) {
      const openJobs = openApprovalWaitSessions(record.id)
      if ([...openJobs].some(s => sameConversation(s, origin))) delivery.settledByJob(record)
      else delivery.deliver(record)
    }
    const reported = settleApprovalWaitJobs(record, getApproval)
    const targets = new Map<string, { target: SessionDescriptor; late: boolean; revive: boolean }>()
    const add = (wake: NonNullable<ApprovalRecord["wake"]>, late: boolean): void => {
      const found = resolveWakeCandidate(registry, wake)
      // A decision (approved or refused) is worth restarting a stopped conversation for. "Nothing was decided"
      // (expired, cancelled) is not: with a 7-day lifetime a restart would bring back old sessions, and their
      // cost, only to say so. Those reach a conversation that is already reachable, else a log line.
      const decided = record.status === "approved" || record.status === "denied"
      if (found?.revive && !decided) {
        log(`[approval-wake] ${record.id}: ${record.status}; ${found.session.id} is stopped and is not restarted for it`)
        return
      }
      const target = found && (!found.revive || restartSession) ? found.session : undefined
      if (!target) log(`[approval-wake] ${record.id}: no reachable conversation for ${wake.sessionId ?? "an unproven target"}; nothing sent`)
      // A session is not told about its own act: the one that cancelled its own request.
      if (!target || (record.cancelledBySession !== undefined && (target.id === record.cancelledBySession || wake.sessionId === record.cancelledBySession))) return
      if (!targets.has(target.id)) targets.set(target.id, { target, late, revive: found!.revive })
    }
    if (record.wake && origin === undefined && !isDelegatedCancel(record)) add(record.wake, false)
    for (const late of getLateWake?.(approvalId) ?? []) {
      if (reported.has(late.sessionId)) continue
      if (origin !== undefined && sameConversation(late.sessionId, origin)) continue
      add({ sessionId: late.sessionId }, true)
    }
    for (const id of reported) targets.delete(id)
    for (const { target, late, revive } of targets.values()) {
      const text = noticeText(record, !late, { ...(opts.isOwner ? { isOwner: opts.isOwner } : {}) })
      if (target.promptQueue?.some(p => p.message === text)) continue
      const provenance = `approval:${record.id}`
      let to = target.id
      const send = async (): Promise<void> => {
        // Revived in place, same conversation; a failure to restart is reported, not turned into another target.
        to = revive ? await restartSession!(target.id) : target.id
        const result = await registry.sendMessage(
          createSessionMessage({ to, from: { relation: "system" }, text, kind: "notice", urgency: "next-turn" }),
          { source: provenance, origin: provenance },
        )
        const refused = (result as { refused?: unknown } | undefined)?.refused
        if (refused !== undefined) log(`[approval-wake] notice for ${record.id} to ${to} refused: ${String(refused)}`)
      }
      void send().catch((err: unknown) => {
        log(`[approval-wake] notice for ${record.id} to ${to} not sent: ${err instanceof Error ? err.message : String(err)}`)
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
    if (sweepTimer) clearTimeout(sweepTimer)
    delivery?.dispose()
    if (delivery) installResumption(undefined)
  }
}

