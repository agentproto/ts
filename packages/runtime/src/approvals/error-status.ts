import { ApprovalError, type ApprovalErrorCode, type ApprovalRecord, type ApprovalStatus } from "./types.js"

const CONSUME_STATE_ERRORS: Partial<Record<ApprovalStatus, ApprovalErrorCode>> = {
  pending: "approval_pending",
  denied: "approval_denied",
  cancelled: "approval_cancelled",
}

export function assertConsumableStatus({ id, status, applied }: ApprovalRecord): void {
  if (status === "consumed") {
    throw new ApprovalError("approval_already_consumed", `approval ${id} was already consumed`)
  }
  if (status === "expired") {
    throw new ApprovalError("approval_expired", `approval ${id} expired before it was consumed`)
  }
  const stateError = CONSUME_STATE_ERRORS[status]
  if (stateError !== undefined) {
    throw new ApprovalError(stateError, `approval ${id} is ${status}`)
  }
  if (status !== "approved" || applied === "not_applied") {
    throw new ApprovalError("approval_not_approved", `approval ${id} is not approved`)
  }
}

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
