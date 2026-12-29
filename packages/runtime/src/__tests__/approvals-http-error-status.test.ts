import { describe, expect, it } from "vitest"

import { errorStatus } from "../approvals/http.js"
import type { ApprovalErrorCode } from "../approvals/types.js"

/** Every code has a status. The record type makes a new code fail to compile here until it is listed. */
const STATUS: Record<ApprovalErrorCode, number> = {
  approval_not_found: 404,
  refusal_unknown: 404,
  approval_not_approved: 409,
  approval_pending: 409,
  approval_denied: 409,
  approval_cancelled: 409,
  approval_reserved: 403,
  approval_already_consumed: 409,
  payload_mismatch: 400,
  approval_expired: 409,
  not_requester: 403,
  approval_not_pending: 409,
  no_agent_identity: 400,
  refused_content: 403,
  exception_closed: 403,
  personal_only: 403,
  field_not_allowed: 400,
  reopen_invalid: 400,
  target_mismatch: 403,
  subject_not_covered: 403,
  owner_unknown: 403,
  not_owner: 403,
  full_view_required: 403,
}

describe("the HTTP status of an approval error", () => {
  it.each(Object.entries(STATUS))("%s answers %i", (code, status) => {
    expect(errorStatus(code as ApprovalErrorCode)).toBe(status)
  })
})
