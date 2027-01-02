/**
 * What a page session may claim: one request, and the act it displayed.
 *
 * The exchange that turns an opener's signed proof into a link session already proves who opened it (`authorizeAppLink`) and the
 * link already names one request (`approvalId` claim). Neither says WHICH version of the request the page put in front of its
 * reader. This decides that, before a token is minted: the request the page asks for must be the one its link names, the daemon
 * must hold it, and the act the page displayed must be the act the request holds now. Anything else is a refusal with a name,
 * because a page that decides something it did not show decides for its reader.
 *
 * Pure: no I/O, no clock. The caller passes the link's claim, what the page asked for, what it displayed, and the stored
 * request. Nothing here mints, decides or writes.
 */

/** Why a page session cannot be bound to this request and act. */
export type PageSessionRefusal =
  /** The link names no request: an approval page's link always names one. */
  | "no_request"
  /** The page asks for a request its link does not name. */
  | "another_request"
  /** The daemon does not hold this request (gone, or never here), or holds it without an act to compare. */
  | "act_unknown"
  /** The page displayed no act, or one that is not the request's own: the request moved since it was rendered. */
  | "act_not_shown"

export interface PageSessionBindingInput {
  /** The `approvalId` claim of the link token the page opened with. */
  claimedApprovalId: string | undefined
  /** The request the page asks this session for (`?approval=`), if it named one. */
  askedApprovalId: string | undefined
  /** The hash of the act the page displayed, as it sends it back. */
  viewedPayloadHash: string | undefined
  /** The request as the daemon holds it right now. */
  approval: { id: string; payloadHash?: string } | undefined
}

export type PageSessionBinding =
  | { ok: true; claims: { approvalId: string; viewedPayloadHash: string } }
  | { ok: false; reason: PageSessionRefusal }

const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed === "" ? undefined : trimmed
}

/**
 * The claims a page session may carry, or the reason it may not be minted. The two claims it returns are the whole point: the
 * request it may read and decide, and the act its decision has to name.
 */
export function pageSessionBinding(input: PageSessionBindingInput): PageSessionBinding {
  const claimed = nonEmpty(input.claimedApprovalId)
  if (claimed === undefined) return { ok: false, reason: "no_request" }
  const asked = nonEmpty(input.askedApprovalId)
  // A link that names one request only ever opens that one: asking for another is not a wider read, it is a mistake or a probe.
  if (asked !== undefined && asked !== claimed) return { ok: false, reason: "another_request" }
  const approval = input.approval
  if (approval === undefined || approval.id !== claimed) return { ok: false, reason: "act_unknown" }
  const act = nonEmpty(approval.payloadHash)
  if (act === undefined) return { ok: false, reason: "act_unknown" }
  // No hash, or another one: the page cannot answer for an act it did not show, and the request may have moved since.
  if (nonEmpty(input.viewedPayloadHash) !== act) return { ok: false, reason: "act_not_shown" }
  return { ok: true, claims: { approvalId: claimed, viewedPayloadHash: act } }
}
