/**
 * Integration: the shared reference workflow
 * (`workflow-runtime/src/__tests__/fixtures/reference-workflow.ts`) driven
 * through the Mastra projection.
 *
 * The reference carries every step kind the ticket names (tool, agent,
 * approval, suspend, gate, pipeline). Mastra can project and RUN the first
 * four; `gate` (always) and `pipeline` (always) are refused with a named
 * `WorkflowProjectionError`, and so is a `suspend`/`approval` nested inside a
 * composite. These tests exercise both halves against the same value, with
 * deterministic fakes and no network or model call.
 */

import { describe, it, expect, beforeEach } from "vitest"
import { Mastra } from "@mastra/core"
import { toMastraWorkflow, WorkflowProjectionError } from "../index.js"
import type { RuntimeWorkflow } from "@agentproto/workflow-runtime"
import {
  createReferenceAgentHost,
  referenceCounters,
  referenceWorkflow,
  withoutKinds,
} from "../../../workflow-runtime/src/__tests__/fixtures/reference-workflow.js"

beforeEach(() => {
  referenceCounters.tallyCalls = 0
})

describe("Mastra projection of the reference workflow", () => {
  it("runs the tool and agent steps end to end with deterministic fakes", async () => {
    const workflow = withoutKinds(referenceWorkflow, ["approval", "suspend", "gate", "pipeline"])
    const host = createReferenceAgentHost()
    const projected = toMastraWorkflow(workflow, { agents: host })

    const run = await projected.createRun()
    const result = await run.start({ inputData: { values: [1, 2, 3] } })

    expect(result.status).toBe("success")
    if (result.status !== "success") throw new Error("unreachable")
    // The tool summed the input, then the agent bound its fixed final message.
    expect(referenceCounters.tallyCalls).toBe(1)
    expect(host.prompts).toEqual(["Draft a short note about the tally."])
    expect(result.result).toEqual({ sessionId: "sess_reference_1", text: "draft ready" })
  })

  it("projects the approval and suspend steps to native Mastra suspend/resume", async () => {
    const workflow = withoutKinds(referenceWorkflow, ["gate", "pipeline"])
    const host = createReferenceAgentHost()
    const projected = toMastraWorkflow(workflow, { agents: host })
    const mastra = new Mastra({ workflows: { [projected.id]: projected } })
    const run = await mastra.getWorkflow(projected.id).createRun()

    const started = await run.start({ inputData: { values: [4, 5] } })
    expect(started.status).toBe("suspended")

    const afterApproval = await run.resume({
      step: "review",
      resumeData: { approved: true, who: "reference-tester" },
    })
    // The next step is the suspend step, so the run parks again.
    expect(afterApproval.status).toBe("suspended")

    const resumed = await run.resume({ step: "pause", resumeData: { ready: true } })
    expect(resumed.status).toBe("success")
    if (resumed.status !== "success") throw new Error("unreachable")
    expect(resumed.result).toEqual({ ready: true })
    expect(referenceCounters.tallyCalls).toBe(1)
  })

  it("refuses gate and pipeline with a named WorkflowProjectionError, eagerly", () => {
    expect(() => toMastraWorkflow(referenceWorkflow)).toThrow(WorkflowProjectionError)
    expect(() => toMastraWorkflow(referenceWorkflow)).toThrow(/check.*gate.*not projectable to Mastra/)

    const withoutGate = withoutKinds(referenceWorkflow, ["gate"])
    expect(() => toMastraWorkflow(withoutGate)).toThrow(WorkflowProjectionError)
    expect(() => toMastraWorkflow(withoutGate)).toThrow(/fan.*pipeline.*not projectable to Mastra/)
  })

  it("refuses a suspend or approval nested inside a composite with the same named error", () => {
    const nestedSuspend: RuntimeWorkflow = {
      id: "nested-suspend",
      steps: [{ kind: "branch", id: "pick", cond: () => true, then: [{ kind: "suspend", id: "wait", on: ["x"] }] }],
    }
    expect(() => toMastraWorkflow(nestedSuspend)).toThrow(WorkflowProjectionError)
    expect(() => toMastraWorkflow(nestedSuspend)).toThrow(/pick\.wait.*suspend/)

    const nestedApproval: RuntimeWorkflow = {
      id: "nested-approval",
      steps: [
        {
          kind: "branch",
          id: "pick",
          cond: () => true,
          then: [{ kind: "approval", id: "sign-off", prompt: () => "ok?", approvers: ["editor"] }],
        },
      ],
    }
    expect(() => toMastraWorkflow(nestedApproval)).toThrow(WorkflowProjectionError)
    expect(() => toMastraWorkflow(nestedApproval)).toThrow(/pick\.sign-off.*approval/)
  })
})
