/**
 * Integration: the shared reference workflow
 * (`workflow-runtime/src/__tests__/fixtures/reference-workflow.ts`) driven
 * through the AI SDK projection.
 *
 * The whole workflow runs behind one `dynamicTool`. AI SDK (one tool call, no
 * external resume path) can project and RUN tool, agent and gate steps;
 * `approval`, `suspend` and `pipeline` are refused with a named
 * `WorkflowProjectionError`. Both halves are asserted against the same
 * reference value, with deterministic fakes and no network or model call.
 */

import { describe, it, expect, beforeEach } from "vitest"
import { toAiSdkWorkflowTool, WorkflowProjectionError } from "../index.js"
import {
  createReferenceAgentHost,
  referenceCounters,
  referenceWorkflow,
  withoutKinds,
} from "../../../workflow-runtime/src/__tests__/fixtures/reference-workflow.js"

beforeEach(() => {
  referenceCounters.tallyCalls = 0
})

describe("AI SDK projection of the reference workflow", () => {
  it("runs the tool and agent steps behind one tool call with deterministic fakes", async () => {
    const workflow = withoutKinds(referenceWorkflow, ["approval", "suspend", "gate", "pipeline"])
    const host = createReferenceAgentHost()
    const tool = toAiSdkWorkflowTool(workflow, { agents: host })

    const output = await tool.execute!({ values: [1, 2, 3] }, { toolCallId: "t1", messages: [] })

    expect(referenceCounters.tallyCalls).toBe(1)
    expect(host.prompts).toEqual(["Draft a short note about the tally."])
    expect(output).toEqual({ sessionId: "sess_reference_1", text: "draft ready" })
  })

  it("projects the gate step too, running it through the runtime engine", async () => {
    const workflow = withoutKinds(referenceWorkflow, ["approval", "suspend", "pipeline"])
    const host = createReferenceAgentHost()
    const tool = toAiSdkWorkflowTool(workflow, { agents: host })

    const output = (await tool.execute!(
      { values: [2, 3] },
      { toolCallId: "t2", messages: [] },
    )) as { ok: boolean; exitCode: number }

    expect(referenceCounters.tallyCalls).toBe(1)
    expect(output.ok).toBe(true)
    expect(output.exitCode).toBe(0)
  })

  it("refuses approval, suspend and pipeline with a named WorkflowProjectionError, eagerly", () => {
    // The full reference stops at its first unprojectable kind, approval.
    expect(() => toAiSdkWorkflowTool(referenceWorkflow)).toThrow(WorkflowProjectionError)
    expect(() => toAiSdkWorkflowTool(referenceWorkflow)).toThrow(/review.*approval.*not projectable to AI SDK/)

    const withoutApproval = withoutKinds(referenceWorkflow, ["approval"])
    expect(() => toAiSdkWorkflowTool(withoutApproval)).toThrow(WorkflowProjectionError)
    expect(() => toAiSdkWorkflowTool(withoutApproval)).toThrow(/pause.*suspend.*not projectable to AI SDK/)

    const withoutApprovalOrSuspend = withoutKinds(referenceWorkflow, ["approval", "suspend"])
    expect(() => toAiSdkWorkflowTool(withoutApprovalOrSuspend)).toThrow(WorkflowProjectionError)
    expect(() => toAiSdkWorkflowTool(withoutApprovalOrSuspend)).toThrow(/fan.*pipeline.*not projectable to AI SDK/)
  })
})
