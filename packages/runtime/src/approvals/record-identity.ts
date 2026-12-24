/**
 * Which launch operator a request carries, and how sure the daemon is of it.
 *
 * Proven: the request was opened by a session the daemon identified itself
 * (`requestedBy.sessionId`), so `originOperator` is that session's operator.
 * Declared: a producer over HTTP only NAMED a session (`originSessionId`), or
 * the requesting session named its operator at launch without proving it; the
 * operator is the registry's answer for that name, a hint, never a right. It
 * only keeps that operator's delegates from answering for the request.
 * A record written before the two were told apart may hold a declared
 * operator in `originOperator`: when `requestedBy` has no session, it is read
 * as declared.
 */

import type { ApprovalRecord } from "./types.js"

export interface RecordIdentity {
  /** The operator of the session that opened the request, as the daemon attested it. */
  proven?: string
  /** The operator of a session that was only named by a producer. */
  declared?: string
}

export function recordIdentityOf(
  record: Pick<ApprovalRecord, "requestedBy" | "originOperator" | "declaredOperator">,
): RecordIdentity {
  const sessionOpened = "sessionId" in record.requestedBy
  const declared = record.declaredOperator ?? (!sessionOpened ? record.originOperator : undefined)
  return {
    ...(sessionOpened && record.originOperator ? { proven: record.originOperator } : {}),
    ...(declared ? { declared } : {}),
  }
}

/** Is `operator` the one that opened the request, proven or only declared? */
export function isRequesterOperator(
  record: Pick<ApprovalRecord, "requestedBy" | "originOperator" | "declaredOperator">,
  operator: string | undefined,
): boolean {
  if (operator === undefined) return false
  const { proven, declared } = recordIdentityOf(record)
  return proven === operator || declared === operator
}
