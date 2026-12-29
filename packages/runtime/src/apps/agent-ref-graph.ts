import type { WorkflowHandle } from "@agentproto/workflow"

type WorkflowStep = WorkflowHandle["steps"][number]

/**
 * Recursively collect every `agent.ref` in the step graph. Returns `false`
 * when a `subworkflow` step is present: its own WORKFLOW.md is not loaded
 * here, so the caller must keep resolving every agent of the app (the
 * pre-filter behaviour).
 */
export function collectAgentRefs(steps: readonly WorkflowStep[], out: Set<string>): boolean {
  for (const step of steps) {
    switch (step.kind) {
      case "agent":
        if (step.agent !== undefined) out.add(step.agent.ref)
        break
      case "map":
      case "loop":
        if (!collectAgentRefs(step.steps, out)) return false
        break
      case "parallel":
        for (const branch of step.branches) {
          if (!collectAgentRefs(branch.steps, out)) return false
        }
        break
      case "subworkflow":
        return false
      default:
        break
    }
  }
  return true
}
