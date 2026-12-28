/**
 * Who is "the same requester". A session is recognised by its own id or by
 * the operator the daemon attested when it launched it. A label, a display
 * name or a declared operator proves nothing. The `claude-desktop` name is
 * shared by every Desktop conversation: it never proves a requester.
 */

import { SHARED_CLAUDE_DESKTOP_ID } from "../../messaging/session-message.js"
import { recordIdentityOf } from "../record-identity.js"
import { byRequester } from "../requester.js"
import type { ApprovalRecord, ApprovalRequester } from "../types.js"

export interface Demandeur {
  /** Session id, absent for the operator principal and for the shared Desktop name. */
  sessionId?: string
  /** The attested launch operator, when the daemon has one. */
  operator?: string
  /** The shared `claude-desktop` name. */
  shared: boolean
  /** The local operator principal (HTTP twins, root `/mcp`). */
  operatorPrincipal: boolean
  /** A page key of one app (`<appId> <whole deviceId>`): never the operator, never a session. */
  device?: string
}

/** One reading for both entries: the session's operator comes from `operatorOf`, the rest from the requester's kind. */
const demandeurOf = (requester: ApprovalRequester, operatorOf: (sessionId: string) => string | undefined): Demandeur =>
  byRequester<Demandeur>(requester, {
    session: s => {
      if (s.sessionId === SHARED_CLAUDE_DESKTOP_ID) return { shared: true, operatorPrincipal: false }
      const operator = operatorOf(s.sessionId)
      return { sessionId: s.sessionId, ...(operator ? { operator } : {}), shared: false, operatorPrincipal: false }
    },
    operator: () => ({ shared: false, operatorPrincipal: true }),
    // A page key of one app: never the operator principal, never a session.
    appDevice: d => ({ device: `${d.appId} ${d.deviceId}`, shared: false, operatorPrincipal: false }),
  })

export function demandeurOfRequester(
  requester: ApprovalRequester,
  recognisedOperatorOfSession: (sessionId: string) => string | undefined,
): Demandeur {
  return demandeurOf(requester, recognisedOperatorOfSession)
}

export function demandeurOfRecord(record: Pick<ApprovalRecord, "requestedBy" | "originOperator" | "declaredOperator">): Demandeur {
  const { proven } = recordIdentityOf(record)
  return demandeurOf(record.requestedBy, () => proven)
}

/** Both proven to be the same requester. The operator principal and the shared name never are. */
export function isSameDemandeur(a: Demandeur, b: Demandeur): boolean {
  // A page key is the same only as itself: never the operator, a session or another key.
  if (a.device !== undefined || b.device !== undefined) return a.device !== undefined && a.device === b.device
  if (a.shared || b.shared || a.operatorPrincipal || b.operatorPrincipal) return false
  if (a.sessionId !== undefined && a.sessionId === b.sessionId) return true
  return a.operator !== undefined && a.operator === b.operator
}

/** A request born of a call (it carries `operationId`) is also the attested operator's own: a later
 *  session of that operator may consume it or withdraw it, as the requester itself may. Read by
 *  `consume` (once the answer is approved) and by `cancel` (while pending), and by nothing else. */
export function isSameAttestedOperator(
  record: Pick<ApprovalRecord, "requestedBy" | "originOperator" | "declaredOperator" | "operationId">,
  requester: ApprovalRequester,
  recognisedOperatorOfSession: (sessionId: string) => string | undefined,
): boolean {
  if (record.operationId === undefined) return false
  return isSameDemandeur(demandeurOfRecord(record), demandeurOfRequester(requester, recognisedOperatorOfSession))
}

/** Can a repeat of a call find a request of this requester at all? */
export function canBeRecognised(d: Demandeur): boolean {
  return !d.shared && !d.operatorPrincipal && (d.sessionId !== undefined || d.operator !== undefined || d.device !== undefined)
}

/** A refusal binds the strictest group the requester belongs to: the proven requester, or everyone
 *  who cannot prove one (all Desktop conversations together, all operator-principal calls together). */
export function sharesRefusalGroup(a: Demandeur, b: Demandeur): boolean {
  if (a.shared && b.shared) return true
  if (a.operatorPrincipal && b.operatorPrincipal) return true
  return isSameDemandeur(a, b)
}
