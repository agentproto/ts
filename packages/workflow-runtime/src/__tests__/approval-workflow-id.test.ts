/**
 * The approval request names the workflow that CONTAINS the step: a subworkflow's own steps are the child's,
 * so a rule written for the parent's step is never read for the child's step of the same name.
 */

import { describe, expect, it } from "vitest"

import { runWorkflow } from "../run-workflow.js"
import type { ApprovalRequest, RuntimeWorkflow } from "../types.js"

const approvalStep = (id: string) => ({ kind: "approval" as const, id, prompt: () => `Approve ${id}?` })

describe("the workflow named on an approval request", () => {
  it("is the parent's for the parent's step and the child's for a step of a subworkflow", async () => {
    const child: RuntimeWorkflow = { id: "child-wf", steps: [approvalStep("signoff")] }
    const parent: RuntimeWorkflow = {
      id: "parent-wf",
      steps: [approvalStep("signoff"), { kind: "subworkflow", id: "inner", workflow: child }],
    }
    const seen: Array<{ workflowId: string; stepId: string }> = []
    await runWorkflow({
      workflow: parent,
      input: {},
      approve: (req: ApprovalRequest) => {
        seen.push({ workflowId: req.workflowId, stepId: req.stepId })
        return true
      },
    })
    expect(seen).toEqual([
      { workflowId: "parent-wf", stepId: "signoff" },
      { workflowId: "child-wf", stepId: "signoff" },
    ])
  })
})
