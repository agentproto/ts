/**
 * The shared cancel right check (used by `cancel` and by `approval_request`
 * with `supersedes`) and the supersede flow: check the old card, create the
 * new one, then cancel the old one with its id as `supersedeBy`.
 *
 * The old card is checked before anything is created. The creation failure
 * leaves the old card untouched. After the new card exists, `cancel` is called
 * with no `await` between the two so no decision can land on the old card in
 * between; its synchronous transition commits before its audit await.
 */

import { sameAppDevice } from "./device-grant/engine-glue.js"
import { isEndedSuccessorCanceller, isSameAttestedOperator, type EndedSuccessorLink } from "./request-intake/demandeur.js"
import { ApprovalError, type ApprovalRecord, type ApprovalRequester } from "./types.js"

/** Same requester? Used by `consume`'s `not_requester` check and by the cancel
 *  right: the operator may act on anything an operator-made request produced;
 *  a session only on its own. */
export function sameRequester(a: ApprovalRequester, b: ApprovalRequester): boolean {
  // Known gap: the shared `claude-desktop` name compares equal across Desktop conversations.
  if ("sessionId" in a && "sessionId" in b) return a.sessionId === b.sessionId
  return ("operator" in a && "operator" in b) || sameAppDevice(a, b)
}

export const normalizeAgent = (raw: string | undefined): string | undefined => {
  const v = raw?.trim().toLowerCase()
  return v ? v : undefined
}

export interface CancelRightContext {
  /** The operator override of `POST /approvals/:id/cancel`; never true for `approval_request`. */
  operatorOverride: boolean
  recognisedOperatorOfSession: (sessionId: string) => string | undefined
  agentIdOfSession?: (sessionId: string) => string | undefined
  endedSuccessorChainOf?: (sessionId: string) => readonly EndedSuccessorLink[] | undefined
}

export interface CancellableRecord {
  existing: ApprovalRecord
  operatorOverride: boolean
  ownRequest: boolean
  viaSuccessor: boolean
}

/** The one verification shared by `cancel` and `approval_request` with `supersedes`:
 *  the card exists, the caller has the right (or the operator override), and it is
 *  still pending. Refuses with the same codes and messages as `cancel`. */
export function assertCancellable(
  existing: ApprovalRecord | undefined,
  id: string,
  requester: ApprovalRequester,
  ctx: CancelRightContext,
): CancellableRecord {
  if (!existing) throw new ApprovalError("approval_not_found", `no approval ${id}`)
  const operatorOverride = ctx.operatorOverride && "operator" in requester && !("appDevice" in existing.requestedBy)
  const ownRequest = sameRequester(existing.requestedBy, requester)
  const viaSuccessor = !operatorOverride && !ownRequest &&
    (isSameAttestedOperator(existing, requester, ctx.recognisedOperatorOfSession) ||
      isEndedSuccessorCanceller(existing, requester, ctx.agentIdOfSession, ctx.endedSuccessorChainOf))
  if (!operatorOverride && !ownRequest && !viaSuccessor) {
    throw new ApprovalError("not_requester", `approval ${id} was not requested by this caller`)
  }
  if (existing.status !== "pending") {
    throw new ApprovalError("approval_not_pending", `approval ${id} is "${existing.status}", not pending`)
  }
  return { existing, operatorOverride, ownRequest, viaSuccessor }
}

export interface SupersedeFailure {
  id: string
  status: string
  stillOpen: boolean
  message: string
}

export interface SupersedeOutcome {
  superseded?: string
  supersedeSkipped?: "same_request"
  supersedeFailed?: SupersedeFailure
}

export interface SupersedeEngine {
  assertCancelable(id: string, requester: ApprovalRequester): ApprovalRecord
  get(id: string): ApprovalRecord | undefined
  cancel(id: string, requester: ApprovalRequester, opts?: { supersedeBy?: string }): Promise<ApprovalRecord>
}

const failureOf = (engine: SupersedeEngine, oldId: string, newId: string, error: unknown): SupersedeFailure => {
  const old = engine.get(oldId)
  const status = old?.status ?? "unknown"
  const stillOpen = status === "pending"
  const reason = error instanceof Error ? error.message : String(error)
  const how = `Close it with approval_cancel: { id: "${oldId}", supersedeBy: "${newId}" }`
  return {
    id: oldId,
    status,
    stillOpen,
    message: stillOpen
      ? `the new approval ${newId} is pending but the old approval ${oldId} is still open (cancellation failed: ${reason}). ${how}`
      : `the new approval ${newId} is pending but the old approval ${oldId} could not be confirmed cancelled (status "${status}", cancellation failed: ${reason}). Check it with approval_get; if still open, ${how}`,
  }
}

/** Create the replacement, then close the old card with `supersedeBy`. The
 *  caller has already checked the old card once before any async validation;
 *  the check is repeated synchronously here, right before the create. */
export async function createSuperseding(
  engine: SupersedeEngine,
  supersedes: string,
  requester: ApprovalRequester,
  create: () => { record: ApprovalRecord; reused: boolean },
): Promise<{ record: ApprovalRecord; reused: boolean } & SupersedeOutcome> {
  engine.assertCancelable(supersedes, requester)
  const out = create()
  if (out.record.id === supersedes) return { ...out, supersedeSkipped: "same_request" }
  // No await between create() and this call: cancel commits its synchronous state change before its audit await.
  let cancellation: Promise<ApprovalRecord>
  try {
    cancellation = engine.cancel(supersedes, requester, { supersedeBy: out.record.id })
  } catch (error) {
    return { ...out, supersedeFailed: failureOf(engine, supersedes, out.record.id, error) }
  }
  try {
    await cancellation
    return { ...out, superseded: supersedes }
  } catch (error) {
    return { ...out, supersedeFailed: failureOf(engine, supersedes, out.record.id, error) }
  }
}
