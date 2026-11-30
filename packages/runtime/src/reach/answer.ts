/**
 * The inbound half of REACH: an adapter's answer (a `ReachAnswer`), applied to
 * the judge of the primitive its subject names — never decided by the adapter.
 *
 * This is the one path an adapter's "the human said yes/no" takes, whatever
 * the adapter is:
 *
 *  - an approval (`dedupeKey` `approval:<id>`) is decided by the engine, as
 *    the channel of the answering surface, ONLY when that channel is
 *    declared on the request — same actor proof, same AIP-7 signature, same
 *    single consumption as any other decide;
 *  - a parked permission (`permission:<id>`) is resolved by the permission
 *    judge (`respondPermission`) with the option the ask offered, fail-closed
 *    on anything unrecognized.
 *
 * An adapter that answers is never believed on its own: its surface's channel
 * must be declared for the fiche (the engine re-checks), and the answer's
 * actor is recorded as evidence. This module is the prerequisite of the
 * unified `ask` (a permission and an approval riding the same REACH route):
 * adapters gain a way to hand a human's answer back without each growing its
 * own decide path.
 */

import type { ReachAnswer } from "@agentproto/reach"

import type { ApprovalDecideEvidence, ApprovalsEngine } from "../approvals/engine.js"
import { ApprovalNotPendingError } from "../approvals/types.js"
import type { PendingPermission } from "../sessions.js"
import { APPROVAL_ASK_OPTIONS, permissionDedupeKey } from "./message.js"

export { permissionDedupeKey }

/** The surface an answer came through: the channel its proof speaks as. */
export interface ReachAnswerSurface {
  /** The AIP-7 decision channel this surface decides as (an adapter channel
   *  the host has enabled). */
  channel: string
}

/** The judges an answer can reach. Which exist depends on what the host
 *  wired; an answer for a judge the host does not have fails closed
 *  (`no_judge`), it is never silently dropped into another judge. */
export interface ReachAnswerJudges {
  approvals?: {
    engine: Pick<ApprovalsEngine, "get" | "decideByChannel">
  }
  permissions?: {
    /** The surface channels the host enabled for answering a parked
     *  permission. A permission carries no per-fiche channel list, so this is
     *  its declaration: a surface outside it decides nothing. */
    channels: readonly string[]
    listPendingPermissions(): PendingPermission[]
    respondPermission(
      id: string,
      input: { decision: "approve" | "deny"; optionId: string; scope: "once" },
    ): Promise<{ ok: boolean }>
  }
}

/** Why an answer was not applied. Every one of these leaves the subject
 *  exactly as it was: pending, awaiting its human. */
export type ReachAnswerRefusal =
  | "unknown_subject"
  | "no_judge"
  | "channel_not_declared"
  | "unknown_option"
  | "not_pending"
  | "apply_failed"

export type ReachAnswerResult =
  | { ok: true; applied: "approval"; approvalId: string; status: "approved" | "denied" }
  | { ok: true; applied: "permission"; permissionId: string }
  | { ok: false; reason: ReachAnswerRefusal }

function subjectOf(dedupeKey: string): { kind: "approval" | "permission"; id: string } | undefined {
  if (dedupeKey.startsWith("approval:")) return { kind: "approval", id: dedupeKey.slice("approval:".length) }
  if (dedupeKey.startsWith("permission:")) return { kind: "permission", id: dedupeKey.slice("permission:".length) }
  return undefined
}

/** The evidence a decide carries when the caller did not build any: the
 *  answer's actor, as recorded — who (kind and id) and what proved them. */
function evidenceOf(answer: ReachAnswer): ApprovalDecideEvidence {
  return {
    ipAddress: answer.actor.kind,
    userAgent: answer.actor.verifiedBy,
    ...(answer.actor.id ? { actorId: answer.actor.id } : {}),
  }
}

/** The decision a permission option stands for, from the option the ask
 *  offered. Anything unrecognized is `undefined` — fail closed. */
function decisionOfOption(option: { optionId: string; kind?: string }): "approve" | "deny" | undefined {
  const kind = option.kind ?? option.optionId
  if (kind.startsWith("allow")) return "approve"
  if (kind.startsWith("reject")) return "deny"
  return undefined
}

/**
 * Apply one adapter's answer to the judge of its subject. Nothing here
 * decides by itself: the engine refuses a channel the request did not
 * declare, the permission judge refuses an option the ask did not offer, and
 * every refusal leaves the subject pending.
 */
export async function applyReachAnswer(
  judges: ReachAnswerJudges,
  surface: ReachAnswerSurface,
  answer: ReachAnswer,
  evidence?: ApprovalDecideEvidence,
): Promise<ReachAnswerResult> {
  const subject = subjectOf(answer.dedupeKey)
  if (!subject) return { ok: false, reason: "unknown_subject" }

  if (subject.kind === "approval") {
    const engine = judges.approvals?.engine
    if (!engine) return { ok: false, reason: "no_judge" }
    const record = engine.get(subject.id)
    if (!record) return { ok: false, reason: "unknown_subject" }
    // An adapter's answer counts only through a surface the fiche declared.
    // The engine re-checks this on the decide; checking here keeps the
    // refusal observable to the adapter (which closes its message either
    // way, the subject stays pending).
    if (!record.channels.includes(surface.channel)) return { ok: false, reason: "channel_not_declared" }
    if (!APPROVAL_ASK_OPTIONS.includes(answer.option as (typeof APPROVAL_ASK_OPTIONS)[number])) {
      return { ok: false, reason: "unknown_option" }
    }
    try {
      const decided = await engine.decideByChannel(
        subject.id,
        answer.option as "approve" | "deny",
        surface.channel,
        evidence ?? evidenceOf(answer),
      )
      return { ok: true, applied: "approval", approvalId: subject.id, status: decided.status as "approved" | "denied" }
    } catch (err) {
      if (err instanceof ApprovalNotPendingError) return { ok: false, reason: "not_pending" }
      if (err instanceof Error && err.message.includes("is not allowed for this approval")) {
        return { ok: false, reason: "channel_not_declared" }
      }
      return { ok: false, reason: "apply_failed" }
    }
  }

  const judge = judges.permissions
  if (!judge) return { ok: false, reason: "no_judge" }
  if (!judge.channels.includes(surface.channel)) return { ok: false, reason: "channel_not_declared" }
  const pending = judge.listPendingPermissions().find(p => p.id === subject.id)
  if (!pending) return { ok: false, reason: "unknown_subject" }
  const option = pending.options.find(o => o.optionId === answer.option)
  if (!option) return { ok: false, reason: "unknown_option" }
  const decision = decisionOfOption(option)
  if (!decision) return { ok: false, reason: "unknown_option" }
  const result = await judge
    .respondPermission(subject.id, { decision, optionId: option.optionId, scope: "once" })
    .catch(() => undefined)
  if (!result || result.ok !== true) return { ok: false, reason: "apply_failed" }
  return { ok: true, applied: "permission", permissionId: subject.id }
}
