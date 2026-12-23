/**
 * An agent's answer to a request (`approve`, `deny`, `decline`), from the first read to the write.
 *
 * The delegations are resolved first (that is asynchronous). Then the request is read AGAIN and the
 * plan is asked again: if it still needs something (a member's delegation that arrived with a consent
 * meanwhile), resolve it and loop. The last pass reads, plans and writes with NO `await` in between, so
 * two answers, or an answer and a step that lapses, can never both pass. A delegation's end date is read
 * in that same step (`DelegationGrant.until`), not at the earlier resolution.
 */

import { canonicalOperatorRef } from "../../sessions/operator.js"
import type { DelegationGrant } from "../engine.js"
import {
  ApprovalDelegateError,
  ApprovalError,
  type ApprovalConsent,
  type ApprovalRecord,
  type DelegateCaller,
  type DelegateVerdict,
} from "../types.js"
import { planDelegateAnswer, planOwnerAnswer } from "./answer.js"
import type { Responders } from "./runtime.js"
import type { StepContext } from "./steps.js"

export interface DelegateFlowDeps {
  liveGet: (id: string) => ApprovalRecord | undefined
  responders: Responders
  contextOf: (record: ApprovalRecord) => StepContext
  defaultChannels: () => readonly string[]
  /** Sign one member's consent on the pinned payload, as an ordinary approval. A failure throws and nothing is counted. */
  signConsent: (record: ApprovalRecord, operator: string, grant: DelegationGrant, caller: DelegateCaller, reason: string | undefined) => Promise<string>
}

export type DelegateOutcome =
  /** One responder decided; the engine signs or audits it. */
  | { kind: "decided"; record: ApprovalRecord; operator: string; grant: DelegationGrant }
  /** A consent was counted; `final` when it completed the group (the request is `approved`). */
  | { kind: "consent"; record: ApprovalRecord; consent: ApprovalConsent; final: boolean }
  /** The responder is in doubt: the request moved on and is still `pending`. */
  | { kind: "declined"; record: ApprovalRecord; operator: string }

export function createDelegateFlow(deps: DelegateFlowDeps) {
  return async (id: string, caller: DelegateCaller, verdict: DelegateVerdict, reason: string | undefined): Promise<DelegateOutcome> => {
    const gone = (): ApprovalError => new ApprovalError("approval_not_found", `no approval ${id}`)
    const operator = caller.operator === undefined ? undefined : canonicalOperatorRef(caller.operator)
    const grants = new Map<string, DelegationGrant | undefined>()
    let holders: string[] | undefined
    let signaturePath: string | undefined
    const resolve = async (record: ApprovalRecord, operators: readonly string[]): Promise<void> => {
      await Promise.all(operators.map(async o => void grants.set(o, await deps.responders.coverAll(record, o))))
    }
    for (let pass = 0; pass < 8; pass++) {
      const existing = deps.liveGet(id)
      if (!existing) throw gone()
      const plan = planDelegateAnswer({
        record: existing, caller, verdict, reason, ctx: deps.contextOf(existing), nowMs: Date.now(),
        defaultChannels: deps.defaultChannels(), grants, holders, signaturePath,
      })
      if (plan.kind === "needs") {
        // Asynchronous part: nothing is written. The next pass reads the request again.
        if (plan.needs.operators.length > 0) await resolve(existing, plan.needs.operators)
        else if (plan.needs.holders) holders = (await deps.responders.holders(existing)).map(h => h.operator)
        else if (plan.needs.signature && operator !== undefined) {
          const grant = grants.get(operator)
          if (grant === undefined) throw new ApprovalDelegateError("not_delegated", `this caller holds no delegation to decide approval ${id}`)
          signaturePath = await deps.signConsent(existing, operator, grant, caller, reason)
        }
        continue
      }
      // From the plan to the write: no await.
      if (plan.kind === "refuse") {
        if (plan.record) deps.responders.settle(plan.record, true)
        throw new ApprovalDelegateError(plan.code, plan.message)
      }
      if (plan.kind === "decide") {
        deps.responders.settle(plan.record, false)
        return { kind: "decided", record: plan.record, operator: operator!, grant: grants.get(operator!)! }
      }
      if (plan.kind === "decline") {
        deps.responders.settle(plan.record, true)
        return { kind: "declined", record: plan.record, operator: operator! }
      }
      if (plan.kind === "consent") {
        deps.responders.settle(plan.record, !plan.final && plan.record.responderStep?.index !== existing.responderStep?.index)
        return { kind: "consent", record: plan.record, consent: plan.consent, final: plan.final }
      }
      throw new ApprovalDelegateError("not_pending", `approval ${id} cannot be answered now`)
    }
    throw new ApprovalDelegateError("not_delegated", `approval ${id} changed while it was being answered`)
  }
}

export interface OwnerFlowDeps {
  liveGet: (id: string) => ApprovalRecord | undefined
  responders: Responders
  contextOf: (record: ApprovalRecord) => StepContext
  defaultChannels: () => readonly string[]
}

/**
 * The owner approves while a group step is current and the owner is one of its members: that is one
 * consent, not the answer of the request. Returns `undefined` when the answer is not that case (the
 * ordinary decide path then runs, which is also how an owner outside the group settles the request).
 */
export function createOwnerFlow(deps: OwnerFlowDeps) {
  return async (id: string, approve: boolean, ownerAnswered: boolean, channel: string, actorId: string | undefined,
    /** Sign the owner's approval as an ordinary one; a failure throws and no consent is counted. */
    signOwner: (record: ApprovalRecord) => Promise<string>): Promise<
    { record: ApprovalRecord; consent?: ApprovalConsent; final: boolean } | undefined
  > => {
    let signaturePath: string | undefined
    for (let pass = 0; pass < 8; pass++) {
      const existing = deps.liveGet(id)
      if (!existing) throw new ApprovalError("approval_not_found", `no approval ${id}`)
      const grants = new Map<string, DelegationGrant | undefined>()
      const operators = existing.responders === undefined ? [] : Array.from(new Set((existing.pendingResponders ?? []).concat((existing.consents ?? []).map(c => c.who))))
        .filter(m => m !== "owner").map(m => canonicalOperatorRef(m.startsWith("operator://") ? `operator:${m.slice(11)}` : m)).filter((o): o is string => o !== undefined)
      // The members' power is read here only when this consent could be the last one.
      for (const o of operators) grants.set(o, await deps.responders.coverAll(existing, o))
      const again = deps.liveGet(id)
      if (!again) throw new ApprovalError("approval_not_found", `no approval ${id}`)
      if (again.consents?.length !== existing.consents?.length || again.responderStep?.index !== existing.responderStep?.index) continue
      const plan = planOwnerAnswer({
        record: again, ctx: deps.contextOf(again), nowMs: Date.now(), defaultChannels: deps.defaultChannels(), grants,
        signaturePath, approve, ownerAnswered, channel, actorId,
      })
      if (plan.kind === "plain") return undefined
      if (plan.kind === "noop") return { record: plan.record, final: false }
      if (plan.kind === "needs") {
        if (plan.needs.signature) signaturePath = await signOwner(again)
        continue
      }
      if (plan.kind === "consent") {
        deps.responders.settle(plan.record, !plan.final && plan.record.responderStep?.index !== again.responderStep?.index)
        return { record: plan.record, consent: plan.consent, final: plan.final }
      }
      throw new ApprovalDelegateError("not_pending", `approval ${id} cannot be answered now`)
    }
    throw new ApprovalDelegateError("not_pending", `approval ${id} changed while it was being answered`)
  }
}
