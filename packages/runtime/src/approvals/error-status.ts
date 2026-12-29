import type { ApprovalError } from "./types.js"

export function errorStatus(code: ApprovalError["code"]): number {
  switch (code) {
    case "approval_not_found":
    case "refusal_unknown":
      return 404
    case "not_requester":
      return 403
    case "approval_already_consumed":
    case "approval_not_pending":
    case "approval_not_approved":
    case "approval_pending":
    case "approval_denied":
    case "approval_cancelled":
    case "approval_expired":
      return 409
    case "refused_content":
    case "exception_closed":
    case "personal_only":
    case "owner_unknown":
    case "not_owner":
    case "full_view_required":
    case "approval_reserved":
    case "target_mismatch":
    case "subject_not_covered":
      return 403
    case "payload_mismatch":
    case "no_agent_identity":
    case "field_not_allowed":
    case "reopen_invalid":
      return 400
  }
}
