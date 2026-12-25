/**
 * The one reading of who opened a request (`ApprovalRecord.requestedBy`). There are exactly three kinds, and code that
 * acts on one goes through `byRequester`, a switch with no default: a fourth kind does not compile until every reader
 * says what it means. Nothing reads "the operator" from the absence of a session id: a page holding a device key
 * (`appDevice`) has none either, and it is never the operator.
 */

import type { ApprovalRequester, AppDeviceRequester } from "./types.js"

export type RequesterKind = "session" | "operator" | "appDevice"

export function requesterKind(r: ApprovalRequester): RequesterKind {
  if ("sessionId" in r) return "session"
  if ("appDevice" in r) return "appDevice"
  if ("operator" in r) return "operator"
  const unknown: never = r
  throw new Error(`unknown requester ${JSON.stringify(unknown)}`)
}

export interface RequesterCases<T> {
  session: (r: { sessionId: string; agentId?: string }) => T
  operator: () => T
  appDevice: (r: AppDeviceRequester["appDevice"]) => T
}

/** What a requester means for the caller, said for each kind. */
export function byRequester<T>(r: ApprovalRequester, cases: RequesterCases<T>): T {
  const kind = requesterKind(r)
  switch (kind) {
    case "session":
      return cases.session(r as { sessionId: string; agentId?: string })
    case "operator":
      return cases.operator()
    case "appDevice":
      return cases.appDevice((r as AppDeviceRequester).appDevice)
  }
}

export interface AuditActor {
  actorKind: "agent" | "operator"
  actorId: string
}

/** The actor an audit line names for this requester. The type argument is explicit: inferred from the first case, `T` would narrow to one kind. */
export const auditActorOf = (r: ApprovalRequester): AuditActor =>
  byRequester<AuditActor>(r, {
    session: s => ({ actorKind: "agent", actorId: s.sessionId }),
    operator: () => ({ actorKind: "operator", actorId: "local" }),
    // Not the operator: the audit names the page's app and short key, under the agent kind the trail already knows.
    appDevice: d => ({ actorKind: "agent", actorId: `app-device:${d.appId}/${d.deviceId.slice(0, 12)}` }),
  })
