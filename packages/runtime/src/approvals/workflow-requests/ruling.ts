/**
 * What the written rules say about one workflow approval step (target `workflow:<workflow>/<step>`).
 *
 * The step is parked whatever the rules say; the ruling only decides what happens next:
 * - `allow`: only an `allow` rule that NAMES a workflow target (the exact step, or `workflow:<id>/*`) approves a step. A broad
 *   `allow` (the `"*"` fallback, a default, a whole category) never does: the step stays parked and is asked as it always was.
 *   `notify` never approves a step: an approval step waits for an approval.
 * - `refuse`: any `deny`, broad or not, rejects the step (its reject branch runs). No exception is offered for a step.
 * - `ask`: the request names the responders of the rule, and both doors enforce them.
 * - `none`: no rule applies; the step behaves as without rules.
 * - `unreadable`: the rules could not be read; the request is for the owner alone, never approved.
 */

import { workflowTarget } from "../../permissions/target-id.js"
import type { CallGate } from "../call-gate/gate.js"
import type { GateOpen } from "../call-gate/types.js"

export type StepRuling =
  | { kind: "none" }
  | { kind: "allow"; rule: string }
  | { kind: "refuse"; rule?: string; message: string }
  | { kind: "ask"; open: GateOpen; rule?: string }
  | { kind: "unreadable" }
  /** A run with no launching session read a rule written for someone else: nobody but the owner answers it. */
  | { kind: "owner" }

/**
 * A rule id is `<layer>:<pattern>`. It names this step's workflow target only when it ends with `:` and exactly the step's
 * target, or exactly `workflow:<id>/*` of this workflow. Anything else (a wildcard workflow, another step, a layer whose own name
 * happens to contain `workflow`) never counts.
 */
export function namesWorkflowTarget(ruleId: string, workflowId: string, stepId: string): boolean {
  return ruleId.endsWith(`:${workflowTarget(workflowId, stepId)}`) || ruleId.endsWith(`:${workflowTarget(workflowId, "*")}`)
}

export async function rulingOf(gate: CallGate | undefined, step: { workflowId: string; stepId: string; runId: string; sessionId?: string }): Promise<StepRuling> {
  if (gate === undefined) return { kind: "none" }
  try {
    const target = workflowTarget(step.workflowId, step.stepId)
    const d = await gate.check({
      site: "workflow", target, payload: { runId: step.runId, workflowId: step.workflowId, stepId: step.stepId },
      pathWithoutRule: true, peek: true, ...(step.sessionId !== undefined ? { sessionId: step.sessionId } : {}),
    })
    switch (d.kind) {
      case "refuse":
        // No launching session (a schedule, the CLI): the daemon reads the rules of every layer, so a `deny` written for one agent would
        // otherwise reject the steps of every scheduled workflow. Only a deny that names this workflow rejects; any other goes to the owner.
        if (step.sessionId === undefined && !d.refusal.ruleIds.some(id => namesWorkflowTarget(id, step.workflowId, step.stepId))) return { kind: "owner" }
        return { kind: "refuse", ...(d.refusal.rule !== undefined ? { rule: d.refusal.rule } : {}), message: d.refusal.message }
      case "ask": return { kind: "ask", open: d.open, ...(d.open.facts.policyRuleId !== undefined ? { rule: d.open.facts.policyRuleId } : {}) }
      // A `notify` is never an approval: the step is parked and asked as it always was.
      case "would-pass": return d.verdict === "allow" && d.ruleIds.length > 0 && d.ruleIds.every(id => namesWorkflowTarget(id, step.workflowId, step.stepId)) ? { kind: "allow", rule: d.ruleIds[0]! } : { kind: "none" }
      default: return { kind: "none" }
    }
  } catch {
    return { kind: "unreadable" }
  }
}
