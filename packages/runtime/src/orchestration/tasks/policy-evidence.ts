import { isSessionInSubtreeScope } from "../../mcp-modern/human-gate.js"
import type { TaskCaller, TaskLedgerRegistry, TaskVerification, TaskVerifySupervisor } from "../task-ledger.js"

export function readTaskPolicyEvidence(
  policyId: string,
  supervisor: TaskVerifySupervisor,
  caller: TaskCaller,
  registry: TaskLedgerRegistry,
): { ok: true; verification: TaskVerification } | { ok: false; conflict: false; error: string } {
  const state = supervisor.getStatus(policyId)
  if (state?.status === "done" && (state.lastGate === undefined || state.lastGate.exitCode === 0)) {
    return {
      ok: true,
      verification: {
        kind: "gate",
        policyId,
        ...(state.lastGate ? { exitCode: state.lastGate.exitCode } : {}),
        ts: new Date().toISOString(),
      },
    }
  }

  // A task write grants no visibility into a policy outside the caller's subtree.
  const scope = caller.kind === "session" && !caller.actsAsOperator ? caller.sessionId : undefined
  const watched = state?.sessionIds?.length ? state.sessionIds : state?.sessionId ? [state.sessionId] : []
  const visible = watched.every(id => isSessionInSubtreeScope(registry, scope, id))
  let detail = "unknown"
  if (state && visible) {
    const gate = state.lastGate ? `, gate exit: ${state.lastGate.exitCode}` : ""
    detail = `not_passed (status: ${state.status}${gate})${state.error ? `: ${state.error}` : ""}`
  }
  return { ok: false, conflict: false, error: `evidence policy "${policyId}": ${detail}` }
}
