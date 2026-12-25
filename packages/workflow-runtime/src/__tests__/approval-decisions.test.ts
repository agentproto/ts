/**
 * AIP-15 `on_approve` / `on_reject` / `on_timeout` of a declarative approval
 * step: where each decision leads, and what is refused when it is compiled.
 */

import { describe, expect, it } from "vitest"
import { WorkflowCompileError, compileWorkflow } from "../compile-workflow.js"
import { compileWorkflowManifest } from "../load-workflow.js"
import { runWorkflow } from "../run-workflow.js"
import type { ApprovalDecision, ApprovalRequest } from "../types.js"

type StepLike = Record<string, unknown>

const YES: ApprovalDecision = { approved: true, who: "ada" }
const NO: ApprovalDecision = { approved: false, who: "ada" }
const LATE: ApprovalDecision = { approved: false, who: "timeout" }

const work = (id: string): StepLike => ({ id, kind: "transform", compute: () => id })
const ask = (fields: StepLike = {}, id = "ok"): StepLike => ({
  id,
  kind: "approval",
  prompt: "Go?",
  approvers: [{ role: "editor" }],
  ...fields,
})
const compile = (steps: StepLike[], more: StepLike = {}) =>
  compileWorkflow({ id: "wf", description: "d", steps, ...more } as never, { tools: {}, candidates: [] })

/** The work steps that ran, those reported skipped, and the run's output. */
async function run(steps: StepLike[], decision: ApprovalDecision | ((req: ApprovalRequest) => ApprovalDecision)) {
  const ran: string[] = []
  const skipped: string[] = []
  const { output } = await runWorkflow({
    workflow: compile(steps),
    input: { items: [1, 2] },
    approve: async (req) => (typeof decision === "function" ? decision(req) : decision),
    onStepComplete: (id, out) => void (out === id && ran.push(id)),
    onStepSkipped: (id) => void skipped.push(id),
  })
  return { ran, skipped, output }
}

describe("approval decisions", () => {
  it("without any of the fields, every decision goes on with the next step", async () => {
    for (const decision of [YES, NO, LATE])
      expect((await run([ask({ timeout_ms: 5 }), work("a"), work("b")], decision)).ran).toEqual(["a", "b"])
  })

  it("on_reject goes to a later step that an approval never runs", async () => {
    const steps = [ask({ on_reject: { next: "refused" } }), work("a"), work("b"), work("refused"), work("end")]
    expect(await run(steps, YES)).toMatchObject({ ran: ["a", "b", "end"], skipped: ["refused"] })
    expect(await run(steps, NO)).toMatchObject({ ran: ["refused", "end"], skipped: ["a", "b"] })
    // Not declared: a timeout is a rejection.
    expect((await run(steps, LATE)).ran).toEqual(["refused", "end"])
  })

  it("on_approve and on_reject are exclusive, in any order", async () => {
    const steps = [ask({ on_reject: { next: "revise" }, on_approve: { next: "send" } }), work("revise"), work("send")]
    expect((await run(steps, YES)).ran).toEqual(["send"])
    expect((await run(steps, NO)).ran).toEqual(["revise"])
  })

  it("on_approve alone leaves a rejection on the next step", async () => {
    const steps = [ask({ on_approve: { next: "send" } }), work("fix"), work("send"), work("end")]
    expect((await run(steps, YES)).ran).toEqual(["send", "end"])
    expect((await run(steps, NO)).ran).toEqual(["fix", "end"])
  })

  it("$end ends the workflow, with the decision as its result", async () => {
    const steps = [ask({ on_reject: { next: "$end" } }), work("a"), ask({ on_reject: { next: "$end" } }, "again"), work("b")]
    expect(await run(steps, NO)).toEqual({ ran: [], skipped: ["a", "again", "b"], output: { approved: false, who: "ada" } })
    expect((await run(steps, (r) => (r.stepId === "ok" ? YES : NO))).ran).toEqual(["a"])
    expect((await run(steps, YES)).ran).toEqual(["a", "b"])
  })

  it("on_timeout: a step, continue, or cancel, apart from a rejection", async () => {
    const steps = (on_timeout: string) => [
      ask({ timeout_ms: 5, on_timeout, on_reject: { next: "$end" } }), work("a"), work("late"), work("end"),
    ]
    expect((await run(steps("late"), LATE)).ran).toEqual(["late", "end"])
    expect((await run(steps("late"), YES)).ran).toEqual(["a", "end"])
    expect((await run(steps("late"), NO)).ran).toEqual([])
    expect((await run(steps("continue"), LATE)).ran).toEqual(["a", "late", "end"])
    expect((await run(steps("continue"), NO)).ran).toEqual([])
    await expect(run(steps("cancel"), LATE)).rejects.toThrow(/'ok' timed out after 5ms: run cancelled/)
    expect((await run(steps("cancel"), NO)).ran).toEqual([])
  })

  it.each([1, 2])("on_timeout: cancel is not collected by a tolerant map (parallelism %i)", async (parallelism) => {
    const body = [ask({ timeout_ms: 5, on_timeout: "cancel" }), work("a")]
    const map = { id: "each", kind: "map", over: "$input.items", parallelism, onError: "collect", steps: body }
    let asked = 0
    await expect(run([map, work("after")], () => (asked++, LATE))).rejects.toThrow(/run cancelled/)
    expect(asked).toBe(parallelism)
  })

  it("on_timeout: cancel is not collected by a tolerant pipeline", async () => {
    const approval = compile([ask({ timeout_ms: 5, on_timeout: "cancel" })]).steps[0]!
    let asked = 0
    const pipeline = {
      kind: "pipeline" as const, id: "p", concurrency: 1, onError: "collect" as const, over: () => [1, 2], stages: [() => approval],
    }
    const approve = async () => (asked++, LATE)
    await expect(runWorkflow({ workflow: { id: "wf", steps: [pipeline] }, input: {}, approve })).rejects.toThrow(/run cancelled/)
    expect(asked).toBe(1)
  })

  const cancels = ask({ timeout_ms: 5, on_timeout: "cancel" })
  const child = { id: "child", description: "d", steps: [cancels] }
  const nested: [string, StepLike][] = [
    ["parallel", { id: "n", kind: "parallel", branches: [{ id: "x", steps: [cancels] }, { id: "y", steps: [work("y")] }] }],
    ["loop", { id: "n", kind: "loop", while: "$input.items", max_iterations: 3, steps: [cancels] }],
    ["subworkflow", { id: "n", kind: "subworkflow", workflow: "child" }],
  ]
  it.each(nested)("on_timeout: cancel ends the run from a %s, also inside a tolerant map", async (_kind, step) => {
    const tolerant = { id: "each", kind: "map", over: "$input.items", onError: "collect", steps: [step] }
    for (const first of [step, tolerant]) {
      const ran: string[] = []
      let asked = 0
      const workflow = compileWorkflow({ id: "wf", description: "d", steps: [first, work("after")] } as never, {
        tools: {}, candidates: [], workflows: { child } as never,
      })
      await expect(
        runWorkflow({
          workflow, input: { items: [1, 2] },
          approve: async () => (asked++, LATE),
          onStepComplete: (id) => void ran.push(id),
        }),
      ).rejects.toThrow(/run cancelled/)
      expect(asked).toBe(1)
      expect(ran).not.toContain("after")
    }
  })

  it("on_timeout: cancel in finally: the other cleanup steps still run, then the run is not a success", async () => {
    const ran: string[] = []
    await expect(
      runWorkflow({
        workflow: compile([work("a")], { finally: [cancels, work("clean")] }),
        input: {},
        approve: async () => LATE,
        onStepComplete: (id) => void ran.push(id),
      }),
    ).rejects.toThrow(/run cancelled/)
    expect(ran).toEqual(["a", "clean"])
  })

  it("tells the host that a timeout cancels the run", async () => {
    const seen: ApprovalRequest[] = []
    await run([ask({ timeout_ms: 5, on_timeout: "cancel" })], (req) => (seen.push(req), YES))
    expect(seen[0]).toMatchObject({ timeoutMs: 5, onTimeout: "cancel" })
  })

  it("each item of a parallel map follows its own decision", async () => {
    const body = [ask({ on_reject: { next: "no" } }), work("yes"), work("no")]
    const map = { id: "each", kind: "map", over: "$input.items", parallelism: 2, steps: body }
    let n = 0
    expect((await run([map], () => (n++ === 0 ? YES : NO))).output).toEqual(["yes", "no"])
  })

  it.each([
    ["an unknown step", [ask({ on_reject: { next: "nope" } }), work("a")], /on_reject\.next targets 'nope'/],
    ["a step backwards", [work("a"), ask({ on_reject: { next: "a" } })], /only lead forward/],
    ["a bare string", [ask({ on_reject: "stop" }), work("a")], /invalid 'on_reject' \("stop"\)/],
    ["no next", [ask({ on_approve: {} }), work("a")], /invalid 'on_approve'/],
    ["another key", [ask({ on_reject: { next: "a", stop: true } }), work("a")], /invalid 'on_reject'/],
    ["an empty field", [ask({ on_reject: null }), work("a")], /invalid 'on_reject' \(null\)/],
    ["an unknown on_timeout", [ask({ timeout_ms: 5, on_timeout: "escalate" }), work("a")], /on_timeout targets 'escalate'/],
    ["on_timeout: $end", [ask({ timeout_ms: 5, on_timeout: "$end" }), work("a")], /invalid 'on_timeout'/],
    ["on_timeout without timeout_ms", [ask({ on_timeout: "cancel" }), work("a")], /no 'timeout_ms'/],
    ["a step nothing leads to", [ask({ on_approve: { next: "b" }, on_reject: { next: "$end" } }), work("a"), work("b")], /step 'a' can never run/],
    ["$end in a nested list", [{ id: "l", kind: "loop", while: "$input.x", max_iterations: 1, steps: [ask({ on_reject: { next: "$end" } })] }], /only supported for a step of the workflow's own list/],
  ])("refuses %s at compile time", (_name, steps, message) => {
    expect(() => compile(steps as StepLike[])).toThrow(WorkflowCompileError)
    expect(() => compile(steps as StepLike[])).toThrow(message)
  })

  it("refuses $end in finally", () => {
    expect(() => compile([work("a")], { finally: [ask({ on_reject: { next: "$end" } })] })).toThrow(/or 'finally'/)
  })

  it("applies from a WORKFLOW.md source", async () => {
    const source = (next: string) => `---
name: Publish
id: publish
description: Two approvals, the second only after a yes.
version: 0.1.0
inputs: {}
outputs: {}
steps:
  - { id: first, kind: approval, prompt: "One?", approvers: [{ role: editor }], on_reject: { next: ${next} } }
  - { id: second, kind: approval, prompt: "Two?", approvers: [{ role: editor }] }
---
`
    const asked: string[] = []
    const approve = async (req: ApprovalRequest) => (asked.push(req.stepId), NO)
    const opts = { tools: {}, candidates: [] }
    await runWorkflow({ workflow: compileWorkflowManifest(source("$end"), opts), input: {}, approve })
    expect(asked).toEqual(["first"])
    expect(() => compileWorkflowManifest(source("stop"), opts)).toThrow(/targets 'stop'/)
  })
})
