/**
 * The one place that decides who an approval wakes when it opens.
 *
 * A request opened by a proven session wakes that session when it is decided, expires or is
 * cancelled, unless the opener asked not to (`wake: false`). Nothing else chooses the target: not a
 * body field, not a label. The opener is proven by the daemon (the requester it derived from the
 * caller's credential); the shared `claude-desktop` name is not a conversation, so it wakes nobody.
 *
 * Sites that hold the call open and wait in-process (`requestHumanApproval`) pass `false`: the
 * caller already learns the answer there and a second message would be noise. If such a wait stops
 * with the request still open, the site arms the wake then (`armWake`).
 */

import { SHARED_CLAUDE_DESKTOP_ID } from "../../messaging/session-message.js"
import { byRequester } from "../requester.js"
import type { ApprovalRequester, ApprovalResumeContract, ApprovalWakeTarget } from "../types.js"

/** The requester's own session when it is a proven conversation, else undefined. */
export function provenOriginOf(requester: ApprovalRequester): string | undefined {
  return "sessionId" in requester && requester.sessionId !== SHARED_CLAUDE_DESKTOP_ID ? requester.sessionId : undefined
}

/**
 * `requested`: what the producer code passed. `false` opts out. For a session requester the target is
 * always that session (a different id passed with it is not honoured). An operator requester proves no
 * conversation: only trusted in-process code can name a target for it.
 */
export function openWakeFor(
  requester: ApprovalRequester,
  requested: ApprovalWakeTarget | false | undefined,
): ApprovalWakeTarget | undefined {
  if (requested === false) return undefined
  return byRequester<ApprovalWakeTarget | undefined>(requester, {
    // Its own conversation, or none (the shared Desktop name).
    session: () => {
      const own = provenOriginOf(requester)
      return own !== undefined ? { sessionId: own } : undefined
    },
    operator: () => requested,
    // A page key proves no conversation, and no code names a target for it.
    appDevice: () => undefined,
  })
}

/** The durable-delivery contract for a request that opens with this wake target, or undefined for none. */
export function resumeContractFor(
  requester: ApprovalRequester,
  wake: ApprovalWakeTarget | undefined,
  approvalId: string,
  now: string,
): ApprovalResumeContract | undefined {
  const own = provenOriginOf(requester)
  if (own === undefined || wake?.sessionId !== own) return undefined
  return { origin: { sessionId: own }, deliveryId: `apv:${approvalId}`, openedAt: now }
}

/** The record fields for a request that opens with this wake: `{ resume }` for a proven session, else nothing. */
export function resumeFieldFor(
  requester: ApprovalRequester,
  wake: ApprovalWakeTarget | undefined,
  approvalId: string,
  now: string,
): { resume?: ApprovalResumeContract } {
  const resume = resumeContractFor(requester, wake, approvalId, now)
  return resume ? { resume } : {}
}
