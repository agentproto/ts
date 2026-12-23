/**
 * Filters of the approvals list: origin, then category, target space,
 * session, identity and state. Every filter reads the derived view of a
 * record, so a record written before these fields existed is listed and
 * filtered like any other, never rewritten.
 */

import { parseApprovalStatus, type ApprovalRecord, type ApprovalStatus } from "./types.js"
import { approvalViewOf, targetSpaceOf, type ApprovalState } from "./classification.js"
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
  /** An operator ref (proven or declared), or {@link UNIDENTIFIED}. */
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
    const { proven, declared } = recordIdentityOf(record)
    if (filter.identity === UNIDENTIFIED) {
      if (proven !== undefined || declared !== undefined) return false
    } else if (proven !== filter.identity && declared !== filter.identity) return false
  }
  if (filter.state !== undefined && view.state !== filter.state) return false
  return true
}

/** Read a filter from query parameters; an unknown or empty value is ignored. */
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
    ...(get("state") ? { state: get("state") as ApprovalState } : {}),
  }
}
