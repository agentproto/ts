/**
 * What an answer does to a request that has responders, decided as a pure function. The engine reads
 * the record, resolves what the plan asks for (delegations, a signature), reads the record AGAIN and
 * asks for the plan again: only the last call is acted on, and it runs with no `await` between the
 * re-read and the write. Nothing here is async.
 *
 * Never an approval by default: every path that cannot be settled (no usable responder, a power that
 * ended, a group that cannot be complete) leaves the request `pending` for the owner.
 */

import { canonicalOperatorRef } from "../../sessions/operator.js"
import type { DelegationGrant } from "../engine.js"
import { isRequesterOperator } from "../record-identity.js"
import {
  DELEGATE_CHANNEL,
  type ApprovalConsent,
  type ApprovalDelegateErrorCode,
  type ApprovalRecord,
  type DelegateCaller,
  type DelegateVerdict,
} from "../types.js"
import {
  advancedRecord,
  consentedIdentities,
  currentIndexOf,
  currentStepOf,
  isGroupStep,
  labelOfIdentity,
  legacyResponders,
  stepIdentities,
  type StepContext,
} from "./steps.js"

/** What a plan needs before it can be final. */
export interface PlanNeeds {
  /** Operators whose delegation (over the target and every subject) must be resolved. */
  operators: string[]
  /** Whether the delegations still valid for a `delegate` step must be listed. */
  holders: boolean
  /** Whether the answer must be signed first (a group consent). */
  signature: boolean
}

export type AnswerPlan =
  | { kind: "needs"; needs: PlanNeeds }
  | { kind: "refuse"; code: ApprovalDelegateErrorCode; message: string; record?: ApprovalRecord }
  /** The responder is in doubt: the request moves on and stays `pending`. */
  | { kind: "decline"; record: ApprovalRecord }
  /** A member consented; `record` is `approved` when it was the last one. */
  | { kind: "consent"; record: ApprovalRecord; consent: ApprovalConsent; final: boolean }
  /** A single answer decides the request. */
  | { kind: "decide"; record: ApprovalRecord }
  /** The answer is not a group consent: the ordinary decide path runs. */
  | { kind: "plain" }
  /** The same identity already consented: nothing changes. */
  | { kind: "noop"; record: ApprovalRecord }

export interface AnswerBase {
  record: ApprovalRecord
  ctx: StepContext
  nowMs: number
  defaultChannels: readonly string[]
  /** Delegations resolved before this synchronous step, by canonical operator. */
  grants: ReadonlyMap<string, DelegationGrant | undefined>
  /** The operators holding a valid delegation for a `delegate` step; absent until listed. */
  holders?: readonly string[] | undefined
  /** The signature of a group consent, once made. */
  signaturePath?: string | undefined
}

export interface DelegateAnswer extends AnswerBase {
  caller: DelegateCaller
  verdict: DelegateVerdict
  reason?: string | undefined
}

const needs = (n: Partial<PlanNeeds>): AnswerPlan => ({ kind: "needs", needs: { operators: [], holders: false, signature: false, ...n } })
const refuse = (code: ApprovalDelegateErrorCode, message: string, record?: ApprovalRecord): AnswerPlan => ({
  kind: "refuse",
  code,
  message,
  ...(record ? { record } : {}),
})

/** A delegation counts only while its end date is in the future, read at this very step. */
const valid = (grant: DelegationGrant | undefined, nowMs: number): grant is DelegationGrant =>
  grant !== undefined && (grant.until === undefined || grant.until > nowMs)

/** The operator members of the current group step, consented or not. */
const operatorMembers = (record: ApprovalRecord, ctx: StepContext): string[] => {
  const step = currentStepOf(record)
  return step === undefined ? [] : stepIdentities(step, ctx).filter((i): i is string => i !== undefined && i !== "owner")
}

/** The record moved to the next usable responder, with what it announces. */
const advanced = (a: AnswerBase, record: ApprovalRecord = a.record): ApprovalRecord =>
  advancedRecord(record, a.nowMs, a.ctx, a.defaultChannels)

/**
 * A consent was made by `identity`. Returns the plan: the consent recorded, the request approved when it
 * was the last one (every member's power re-read here, in the same synchronous step as the write), or the
 * request moved on when a member lost its power. The consents stay recorded either way.
 */
function consentPlan(a: AnswerBase, identity: string, channel: string, by?: string, reason?: string, actorId?: string): AnswerPlan {
  const record = a.record
  if (a.signaturePath === undefined) return needs({ signature: true })
  const decidedAt = new Date(a.nowMs).toISOString()
  const consent: ApprovalConsent = { who: identity, step: currentIndexOf(record), channel, decidedAt, signaturePath: a.signaturePath }
  const consents = [...(record.consents ?? []), consent]
  const withConsent: ApprovalRecord = { ...record, consents }
  const done = consentedIdentities(withConsent)
  const members = stepIdentities(currentStepOf(record)!, a.ctx).filter((i): i is string => i !== undefined)
  const remaining = members.filter(m => !done.has(m))
  if (remaining.length > 0) {
    return { kind: "consent", final: false, consent, record: { ...withConsent, pendingResponders: remaining.map(labelOfIdentity) } }
  }
  // The last consent: the power of every operator member is read again, here.
  const missing = operatorMembers(record, a.ctx).filter(m => !a.grants.has(m))
  if (missing.length > 0) return needs({ operators: missing })
  if (operatorMembers(record, a.ctx).some(m => !valid(a.grants.get(m), a.nowMs))) {
    return { kind: "consent", final: false, consent, record: advanced(a, withConsent) }
  }
  const approved: ApprovalRecord = {
    ...withConsent,
    status: "approved",
    pendingResponders: [],
    decision: {
      decision: "approved",
      channel,
      decidedAt,
      signaturePath: a.signaturePath,
      ...(actorId ? { actorId } : {}),
      ...(by ? { by } : {}),
      ...(reason ? { reason } : {}),
    },
  }
  return { kind: "consent", final: true, consent, record: approved }
}

/** The plan for an agent's answer (`approve`, `deny` or `decline`). */
export function planDelegateAnswer(a: DelegateAnswer): AnswerPlan {
  const { record, caller } = a
  const id = record.id
  if (record.status !== "pending") return refuse("not_pending", `approval ${id} is "${record.status}", not pending`)
  if (record.personal) return refuse("personal_only", `approval ${id} is for the owner in person`)
  const sequenced = record.responders !== undefined
  const step = sequenced ? currentStepOf(record) : undefined
  if (!sequenced && record.approver !== "agent" && record.approver !== "any") {
    return refuse("human_only", `approval ${id} is for a human to decide`)
  }
  // Late: the request has moved to the owner (or no responder is left). The same request, the answer refused.
  if (sequenced && (step === undefined || (!isGroupStep(step) && step.who === "owner"))) {
    return refuse("not_delegated", `approval ${id} is no longer waiting for this responder`)
  }
  const operator = caller.operator === undefined ? undefined : canonicalOperatorRef(caller.operator)
  const self = (caller.sessionId !== undefined && caller.sessionId === record.originSessionId) || isRequesterOperator(record, operator)
  const notDelegated = (record2?: ApprovalRecord): AnswerPlan =>
    refuse("not_delegated", `this caller holds no delegation to decide approval ${id}`, record2)
  if (operator === undefined || self) return notDelegated()
  if (record.approverOperator !== undefined && (operator !== record.approverOperator || !caller.sessionId)) return notDelegated()
  // Whose turn it is: a named operator, a group member that has not consented, or any delegate.
  const identities = step === undefined ? [] : stepIdentities(step, a.ctx)
  const group = step !== undefined && isGroupStep(step)
  if (sequenced && step !== undefined && !group && step.who !== "delegate" && !identities.includes(operator)) return notDelegated()
  if (group && (!identities.includes(operator) || consentedIdentities(record).has(operator))) return notDelegated()
  // The power, read now.
  if (!a.grants.has(operator)) return needs({ operators: [operator] })
  if (!valid(a.grants.get(operator), a.nowMs)) {
    if (!sequenced) return notDelegated()
    if (step !== undefined && !group && step.who === "delegate") {
      if (a.holders === undefined) return needs({ holders: true })
      // Another delegate still holds a valid delegation: the step stays.
      return a.holders.some(h => !isRequesterOperator(record, h)) ? notDelegated() : notDelegated(advanced(a))
    }
    // A named operator, or a group member, whose power ended: the same request goes on.
    return notDelegated(advanced(a))
  }
  if (a.verdict === "decline") {
    const base = sequenced ? record : { ...record, responders: legacyResponders(record) ?? [], responderStep: { index: 0, startedAt: new Date(a.nowMs).toISOString() } }
    return { kind: "decline", record: advanced(a, base) }
  }
  const by = `delegated:${operator}`
  const reason = a.reason
  if (group) {
    if (a.verdict === "approve") {
      const missing = operatorMembers(record, a.ctx).filter(m => !a.grants.has(m) && consentedIdentities(record).has(m))
      if (missing.length > 0) return needs({ operators: missing })
      return consentPlan(a, operator, DELEGATE_CHANNEL, by, reason)
    }
  }
  const decided: ApprovalRecord = {
    ...record,
    status: a.verdict === "approve" ? "approved" : "denied",
    decision: {
      decision: a.verdict === "approve" ? "approved" : "denied",
      channel: DELEGATE_CHANNEL,
      decidedAt: new Date(a.nowMs).toISOString(),
      by,
      ...(reason ? { reason } : {}),
    },
  }
  return { kind: "decide", record: decided }
}

/**
 * The plan for the owner's answer on an authenticated channel. An owner who is a member of the current
 * group step brings its own consent only; anywhere else, and for a no, the answer settles the request as
 * it always did (`plain`).
 */
export function planOwnerAnswer(a: AnswerBase & { approve: boolean; ownerAnswered: boolean; channel: string; actorId?: string | undefined }): AnswerPlan {
  const { record } = a
  const step = record.responders === undefined || record.status !== "pending" ? undefined : currentStepOf(record)
  if (!a.approve || !a.ownerAnswered || step === undefined || !isGroupStep(step)) return { kind: "plain" }
  if (!stepIdentities(step, a.ctx).includes("owner")) return { kind: "plain" }
  if (consentedIdentities(record).has("owner")) return { kind: "noop", record }
  return consentPlan(a, "owner", a.channel, undefined, undefined, a.actorId)
}
