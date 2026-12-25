export { needsNativeApproval, useNativeDeclarationsForTest } from "./declared.js"
export { NATIVE_APPROVALS_ENV, nativeApprovalMode, type NativeApprovalMode } from "./mode.js"
export {
  nativeApprovalsReport,
  nativePayloadOf,
  recordNativeApproval,
  resetNativeApprovalObservations,
  type NativeApprovalEntry,
  type NativeApprovalCounts,
  type NativeApprovalOutcome,
  type NativeApprovalsReport,
} from "./observations.js"
