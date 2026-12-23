/**
 * Filters of the approvals list: origin, then category, target space,
 * session, identity and state. Every filter reads the derived view of a
 * record, so a record written before these fields existed is listed and
 * filtered like any other, never rewritten.
 */

import { APPROVAL_STATUSES, parseApprovalStatus, type ApprovalRecord, type ApprovalStatus } from "./types.js"
import { APPROVAL_CATEGORIES, APPROVAL_STATES, approvalViewOf, targetSpaceOf, type ApprovalState } from "./classification.js"
import { recordIdentityOf } from "./record-identity.js"

/** The `identity` filter value that asks for the requests no operator is known for. */
export const UNIDENTIFIED = "unidentified"

export interface ApprovalListFilter {
  status?: ApprovalStatus
  /** Origin type and id. Match verified origins only. */
  sourceType?: string
  sourceId?: string
  /** `false` lists the requests without a verified origin (an absent origin included). */
  sourceVerified?: boolean
  category?: string
  /** The target space (`app`, `imported`, `harness`...). */
  space?: string
  /** The session that opened the request or that it was asked for. */
  sessionId?: string
  /** A proven operator ref, or {@link UNIDENTIFIED} (no proven identity). */
  identity?: string
  state?: ApprovalState
}

export function matchesApprovalFilter(record: ApprovalRecord, filter: ApprovalListFilter): boolean {
  if (filter.status !== undefined && record.status !== filter.status) return false
  const view = approvalViewOf(record)
  if (filter.sourceType !== undefined || filter.sourceId !== undefined) {
    const s = view.source
    if (!s || !s.verified) return false
    if (filter.sourceType !== undefined && s.type !== filter.sourceType) return false
    if (filter.sourceId !== undefined && s.id !== filter.sourceId) return false
  }
  if (filter.sourceVerified === false && view.source?.verified === true) return false
  if (filter.sourceVerified === true && view.source?.verified !== true) return false
  if (filter.category !== undefined && view.category !== filter.category) return false
  if (filter.space !== undefined && targetSpaceOf(record) !== filter.space) return false
  if (filter.sessionId !== undefined) {
    const own = "sessionId" in record.requestedBy ? record.requestedBy.sessionId : undefined
    if (record.originSessionId !== filter.sessionId && own !== filter.sessionId) return false
  }
  if (filter.identity !== undefined) {
    // Only the identity the daemon proved: a session that was merely named never matches.
    const { proven } = recordIdentityOf(record)
    if (filter.identity === UNIDENTIFIED ? proven !== undefined : proven !== filter.identity) return false
  }
  if (filter.state !== undefined && view.state !== filter.state) return false
  return true
}

/**
 * The first query parameter whose value is not one the daemon knows, as a message that names the
 * admitted values; `undefined` when every value is fine. `status`, `category` and `state` are closed
 * lists. `source` and `space` are open (a producer may bring a new type or space): an unknown value
 * there is a normal empty result, never an error.
 */
export function invalidApprovalFilter(qs: URLSearchParams): string | undefined {
  const closed: [string, readonly string[]][] = [
    ["status", APPROVAL_STATUSES],
    ["category", APPROVAL_CATEGORIES],
    ["state", APPROVAL_STATES],
  ]
  for (const [name, admitted] of closed) {
    const v = qs.get(name)?.trim()
    if (v && !admitted.includes(v)) return `unknown ${name} "${v}"; admitted: ${admitted.join(", ")}`
  }
  return undefined
}

/** Read a filter from query parameters. Empty values are ignored; check {@link invalidApprovalFilter} first for the closed lists. */
export function parseApprovalFilter(qs: URLSearchParams): ApprovalListFilter {
  const get = (k: string): string | undefined => {
    const v = qs.get(k)?.trim()
    return v ? v : undefined
  }
  const status = parseApprovalStatus(qs.get("status"))
  const verified = get("sourceVerified")
  return {
    ...(status ? { status } : {}),
    ...(get("source") ? { sourceType: get("source")! } : {}),
    ...(get("sourceId") ? { sourceId: get("sourceId")! } : {}),
    ...(verified === "true" || verified === "false" ? { sourceVerified: verified === "true" } : {}),
    ...(get("category") ? { category: get("category")! } : {}),
    ...(get("space") ? { space: get("space")! } : {}),
    ...(get("session") ? { sessionId: get("session")! } : {}),
    ...(get("identity") ? { identity: get("identity")! } : {}),
    ...(APPROVAL_STATES.find(s => s === get("state")) ? { state: APPROVAL_STATES.find(s => s === get("state"))! } : {}),
  }
}
