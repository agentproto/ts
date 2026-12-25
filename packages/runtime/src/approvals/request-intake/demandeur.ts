/**
 * Who is "the same requester". A session is recognised by its own id or by
 * the operator the daemon attested when it launched it. A label, a display
 * name or a declared operator proves nothing. The `claude-desktop` name is
 * shared by every Desktop conversation: it never proves a requester.
 */

import { SHARED_CLAUDE_DESKTOP_ID } from "../../messaging/session-message.js"
import { recordIdentityOf } from "../record-identity.js"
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

const deviceKey = (r: { appDevice: { appId: string; deviceId: string } }): string => `${r.appDevice.appId} ${r.appDevice.deviceId}`

export function demandeurOfRequester(
  requester: ApprovalRequester,
  recognisedOperatorOfSession: (sessionId: string) => string | undefined,
): Demandeur {
  if ("appDevice" in requester) return { device: deviceKey(requester), shared: false, operatorPrincipal: false }
  if (!("sessionId" in requester)) return { shared: false, operatorPrincipal: true }
  if (requester.sessionId === SHARED_CLAUDE_DESKTOP_ID) return { shared: true, operatorPrincipal: false }
  const operator = recognisedOperatorOfSession(requester.sessionId)
  return { sessionId: requester.sessionId, ...(operator ? { operator } : {}), shared: false, operatorPrincipal: false }
}

export function demandeurOfRecord(record: Pick<ApprovalRecord, "requestedBy" | "originOperator" | "declaredOperator">): Demandeur {
  const by = record.requestedBy
  if ("appDevice" in by) return { device: deviceKey(by), shared: false, operatorPrincipal: false }
  if (!("sessionId" in by)) return { shared: false, operatorPrincipal: true }
  if (by.sessionId === SHARED_CLAUDE_DESKTOP_ID) return { shared: true, operatorPrincipal: false }
  const { proven } = recordIdentityOf(record)
  return { sessionId: by.sessionId, ...(proven ? { operator: proven } : {}), shared: false, operatorPrincipal: false }
}

/** Both proven to be the same requester. The operator principal and the shared name never are. */
export function isSameDemandeur(a: Demandeur, b: Demandeur): boolean {
  // A page key is the same only as itself: never the operator, a session or another key.
  if (a.device !== undefined || b.device !== undefined) return a.device !== undefined && a.device === b.device
  if (a.shared || b.shared || a.operatorPrincipal || b.operatorPrincipal) return false
  if (a.sessionId !== undefined && a.sessionId === b.sessionId) return true
  return a.operator !== undefined && a.operator === b.operator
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
