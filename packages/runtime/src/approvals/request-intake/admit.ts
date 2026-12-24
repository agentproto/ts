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
import { demandeurOfRecord, demandeurOfRequester, isSameDemandeur, type Demandeur } from "./demandeur.js"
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
  recognisedOperatorOfSession: (sessionId: string) => string | undefined
  enabledChannels: readonly ApprovalChannel[]
  /** The enabled channels on which the host can recognise the owner. A personal request is opened on these only. */
  ownerChannels: readonly ApprovalChannel[]
  /** What to set to make the owner recognisable, from the surface module that knows the channel. */
  ownerHint?: string | undefined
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
  const demandeur = demandeurOfRequester(requester, ctx.recognisedOperatorOfSession)
  const subjects = normalizeSubjects(req.target, intake.subjects)
  const records = Array.from(ctx.records)
  const adjust: IntakeAdjustments = {
    approver: req.approver,
    approverOperator: req.approverOperator,
    fields: { operationId: intake.operationId },
  }
  let personal = intake.personal === true

  if (intake.reopens !== undefined) {
    // A retry of the same reopening finds the request it opened, even once a yes has lifted the refusal.
    const named = records.find(r => r.id === intake.reopens?.requestId)
    if (intake.reuse) {
      const again = findReusable(records, {
        demandeur,
        target: req.target,
        payloadHash: req.payloadHash,
        subjects,
        class: personal || named?.personal === true ? "personal" : req.voluntary ? "voluntary" : "ordinary",
        reopens: intake.reopens.requestId,
      })
      if (again) return { reused: again }
    }
    // An approval already used is used: say so, rather than call the reason invalid.
    const used = records.find(r => r.status === "consumed" && r.reopens === intake.reopens?.requestId &&
      r.payloadHash === req.payloadHash && targetOfRecord(r) === req.target && isSameDemandeur(demandeurOfRecord(r), demandeur))
    if (used) {
      throw new ApprovalError("approval_already_consumed", `the approval of this reopening (${used.id}) was already used by a call; a new call needs a new request`, { consumedRequestId: used.id })
    }
    const refused = reopenedRefusal(records, intake.reopens, demandeur, req)
    const reason = intake.reopens.reason.trim().slice(0, APPROVAL_CANCEL_REASON_MAX)
    if (reason === "") throw new ApprovalError("reopen_invalid", "reopens needs a new reason")
    routeToWhoSaidNo(adjust, refused, ctx.enabledChannels)
    adjust.fields.reopens = refused.id
    adjust.fields.reopenReason = reason
    // A reopened personal request stays personal, whether or not the agent asks again.
    personal = personal || refused.personal === true
  } else if (intake.enforceRefusal) {
    const refusal = findRefusal(records, { demandeur, target: req.target, payloadHash: req.payloadHash })
    if (refusal) {
      throw new ApprovalError("refused_content", `this content was refused by request ${refusal.id}; reopen it with a new reason`, { refusedRequestId: refusal.id })
    }
  }
  if (personal) {
    const base = adjust.channels ?? ctx.enabledChannels
    const channels = base.filter(c => ctx.ownerChannels.includes(c))
    if (channels.length === 0) {
      throw new ApprovalError(
        "owner_unknown",
        "this host cannot tell who the owner is, so a personal request would be answerable by anyone: it needs exactly one declared human owner on an enabled approval channel that verifies who answers" +
          (ctx.ownerHint ? `. ${ctx.ownerHint}` : ""),
      )
    }
    adjust.channels = channels
  }
  if (intake.exception?.closed) {
    throw new ApprovalError("exception_closed", "this rule admits no exception (exception: none)")
  }

  if (intake.reuse) {
    const cls: RequestClass = personal ? "personal" : intake.exception ? "exception" : req.voluntary ? "voluntary" : "ordinary"
    const query = {
      demandeur,
      target: req.target,
      payloadHash: req.payloadHash,
      subjects,
      ...(adjust.fields.reopens ? { reopens: adjust.fields.reopens } : {}),
    }
    const found = findReusable(records, { ...query, class: cls })
    if (found) return { reused: found }
    // The same call asked again without `personal` finds the personal request, open or approved and not yet consumed: it never opens a second one a delegate could answer.
    if (cls !== "personal") {
      const personalOpen = findReusable(records, { ...query, class: "personal" })
      if (personalOpen) return { reused: personalOpen }
    }
  }

  if (subjects.length > 0) adjust.fields.subjects = subjects
  if (intake.policyRuleIds && intake.policyRuleIds.length > 0) adjust.fields.policyRuleIds = [...intake.policyRuleIds]
  if (personal) {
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

/** The request the engine opens: the approver the intake settled, and the reason and rule it recorded. */
export function withIntake<I extends { approver?: ApprovalApprover; approverOperator?: string; facts?: object }>(
  input: I,
  open: IntakeAdjustments,
): I {
  return {
    ...input,
    approver: open.approver,
    approverOperator: open.approverOperator,
    facts: {
      ...input.facts,
      ...(open.reason ? { reason: open.reason } : {}),
      ...(open.policyRuleId ? { policyRuleId: open.policyRuleId } : {}),
    },
  }
}

/** The refusal a new reason is brought for: it must still bind this content, and belong to the proven requester.
 *  A shared Desktop name never reopens another conversation's refusal. */
function reopenedRefusal(
  records: readonly ApprovalRecord[],
  reopens: NonNullable<RequestIntake["reopens"]>,
  demandeur: Demandeur,
  req: IntakeRequest,
): ApprovalRecord {
  const refused = records.find(r => r.id === reopens.requestId)
  const mine = refused !== undefined && isSameDemandeur(demandeurOfRecord(refused), demandeur)
  const binds = refused !== undefined && refusalBinds(refused, records, { demandeur, target: req.target, payloadHash: req.payloadHash })
  if (!refused || !mine || !binds) {
    throw new ApprovalError("reopen_invalid", "reopens must name a refusal that still binds this content")
  }
  return refused
}

/** It goes to whoever said no, never down a sequence. A human refusal whose channel is no longer
 *  enabled goes to the owner: the approver the agent asked for is dropped. */
function routeToWhoSaidNo(adjust: IntakeAdjustments, refused: ApprovalRecord, enabled: readonly ApprovalChannel[]): void {
  const by = refused.decision?.by
  if (by?.startsWith("delegated:")) {
    adjust.approver = "agent"
    adjust.approverOperator = by.slice("delegated:".length)
    return
  }
  adjust.approver = undefined
  adjust.approverOperator = undefined
  const channel = refused.decision?.channel
  if (channel !== undefined && channel !== UNDELIVERED_CHANNEL && enabled.includes(channel)) adjust.channels = [channel]
}

export { requestClassOf }
