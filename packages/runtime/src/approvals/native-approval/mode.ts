/**
 * Observation first. By default a call of a tool declared `access: "approve"` is only written to the
 * observation log (`observations.ts`, read at `GET /identity` under `nativeApprovals`) and runs as before.
 * Setting `AGENTPROTO_NATIVE_APPROVALS=enforce` in the daemon's environment (read at each call, so the
 * daemon must be started with it) makes every such call ask a human and wait for the answer.
 * Read the log before switching: every call it lists would then wait for a person.
 */

export const NATIVE_APPROVALS_ENV = "AGENTPROTO_NATIVE_APPROVALS"

export type NativeApprovalMode = "observe" | "enforce"

/** `enforce` only when the variable says exactly that; anything else, or nothing, observes. */
export function nativeApprovalMode(): NativeApprovalMode {
  return process.env[NATIVE_APPROVALS_ENV]?.trim().toLowerCase() === "enforce" ? "enforce" : "observe"
}
