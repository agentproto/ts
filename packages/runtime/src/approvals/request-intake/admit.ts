/**
 * What the engine does with a request that carries an `intake`: refuse what
 * must be refused, find the request a repeat of the call already has, or say
 * what the new request must carry. Pure over the request table; the engine
 * calls it and writes with no `await` in between, so concurrent repeats see
 * each other.
 *
 * `intake` is built by daemon code only. The model-callable tool and the HTTP
 * route never copy a caller's field into it (`caller-fields.ts`).
 */

import { APPROVAL_CANCEL_REASON_MAX, ApprovalError, UNDELIVERED_CHANNEL, type ApprovalApprover, type ApprovalChannel, type ApprovalRecord } from "../types.js"
import { demandeurOfRecord, demandeurOfRequester, isSameDemandeur } from "./demandeur.js"
import { findRefusal, findReusable, refusalBinds, requestClassOf, targetOfRecord, type RequestClass } from "./lookup.js"
import { normalizeSubjects } from "./subjects.js"
import type { ApprovalRequester } from "../types.js"

export interface RequestIntake {
  /** Created by the daemon at the entry of the call (`newOperationId`). */
  operationId: string
  /** Other targets the same call touches, computed by the daemon from declarations. */
  subjects?: readonly string[]
  /** Every rule retained when several subjects resolved equally strictly. */
  policyRuleIds?: readonly string[]
  /** The agent asked for the owner in person. Only `true` exists. */
  personal?: true
  /** The agent brings a new reason for a content that was refused. */
  reopens?: { requestId: string; reason: string }
  /** An exception to a `deny` rule: `rule` is the rule departed from; `closed` is `exception: none`. */
  exception?: { rule: string; closed?: boolean }
  /** Find the open request or the unconsumed approval of the same requester instead of opening one. */
  reuse?: boolean
  /** Refuse the content a no still binds (`refused_content`). Set for a call the daemon controls. */
  enforceRefusal?: boolean
}

export interface IntakeContext {
  records: Iterable<ApprovalRecord>
  attestedOperatorOfSession: (sessionId: string) => string | undefined
  enabledChannels: readonly ApprovalChannel[]
  /** What the host knows of its humans: personal needs a way to tell the owner. */
  ownerKnown: boolean
}

export interface IntakeAdjustments {
  approver?: ApprovalApprover | undefined
  approverOperator?: string | undefined
  channels?: readonly ApprovalChannel[] | undefined
  /** Facts to write on the record (`reason: "exception"`, the rule). */
  reason?: "exception"
  policyRuleId?: string
  /** Fields written on the record. */
  fields: Pick<ApprovalRecord, "operationId"> & Partial<Pick<ApprovalRecord, "subjects" | "policyRuleIds" | "personal" | "reopens" | "reopenReason">>
}

export type IntakeOutcome = { reused: ApprovalRecord } | { open: IntakeAdjustments }

export interface IntakeRequest {
  target: string | undefined
  payloadHash: string
  voluntary: boolean
  /** The approver the caller asked for, and the operator that pins it. */
  approver: ApprovalApprover | undefined
  approverOperator: string | undefined
}

export function admitIntake(
  ctx: IntakeContext,
  intake: RequestIntake,
  requester: ApprovalRequester,
  req: IntakeRequest,
): IntakeOutcome {
  if (intake.personal && !ctx.ownerKnown) {
    throw new ApprovalError("owner_unknown", "this host knows several humans and cannot tell the owner: a personal request would be decidable by any of them")
  }
  if (intake.exception?.closed) {
    throw new ApprovalError("exception_closed", "this rule admits no exception (exception: none)")
  }
  const demandeur = demandeurOfRequester(requester, ctx.attestedOperatorOfSession)
  const subjects = normalizeSubjects(req.target, intake.subjects)
  const cls: RequestClass = intake.personal ? "personal" : intake.exception ? "exception" : req.voluntary ? "voluntary" : "ordinary"
  const records = Array.from(ctx.records)

  const adjust: IntakeAdjustments = {
    approver: req.approver,
    approverOperator: req.approverOperator,
    fields: { operationId: intake.operationId },
  }

  if (intake.reopens !== undefined) {
    const refused = records.find(r => r.id === intake.reopens?.requestId)
    const reason = intake.reopens.reason.trim().slice(0, APPROVAL_CANCEL_REASON_MAX)
    const live = refused !== undefined && refusalBinds(refused, records, { demandeur, target: req.target, payloadHash: req.payloadHash })
    // Only the proven requester reopens: a shared Desktop name never reopens another conversation's refusal.
    const mine = refused !== undefined && isSameDemandeur(demandeurOfRecord(refused), demandeur)
    if (!refused || !live || !mine || reason === "" || refused.payloadHash !== req.payloadHash || targetOfRecord(refused) !== req.target) {
      throw new ApprovalError("reopen_invalid", "reopens must name a refusal that still binds this content, with a new reason")
    }
    // It goes to whoever said no, never down a sequence.
    const by = refused.decision?.by
    if (by?.startsWith("delegated:")) {
      adjust.approver = "agent"
      adjust.approverOperator = by.slice("delegated:".length)
    } else if (refused.decision && refused.decision.channel !== UNDELIVERED_CHANNEL && ctx.enabledChannels.includes(refused.decision.channel)) {
      adjust.approver = undefined
      adjust.approverOperator = undefined
      adjust.channels = [refused.decision.channel]
    }
    adjust.fields.reopens = refused.id
    adjust.fields.reopenReason = reason
  } else if (intake.enforceRefusal) {
    const refusal = findRefusal(records, { demandeur, target: req.target, payloadHash: req.payloadHash })
    if (refusal) {
      throw new ApprovalError("refused_content", `this content was refused by request ${refusal.id}; reopen it with a new reason`, { refusedRequestId: refusal.id })
    }
  }

  if (intake.reuse) {
    const found = findReusable(records, {
      demandeur,
      target: req.target,
      payloadHash: req.payloadHash,
      subjects,
      class: cls,
      ...(adjust.fields.reopens ? { reopens: adjust.fields.reopens } : {}),
    })
    if (found) return { reused: found }
  }

  if (subjects.length > 0) adjust.fields.subjects = subjects
  if (intake.policyRuleIds && intake.policyRuleIds.length > 0) adjust.fields.policyRuleIds = [...intake.policyRuleIds]
  if (intake.personal) {
    // Its responders are the owner whatever else asked.
    adjust.fields.personal = true
    adjust.approver = undefined
    adjust.approverOperator = undefined
  }
  if (intake.exception) {
    adjust.reason = "exception"
    adjust.policyRuleId = intake.exception.rule
  }
  return { open: adjust }
}

export { requestClassOf }
