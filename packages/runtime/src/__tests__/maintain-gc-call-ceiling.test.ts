/**
 * The maintain workflow's long gc calls (worktree_gc, branch_gc,
 * sandbox_checkpoint_gc) used to be cut at 30 s: the daemon's passthrough
 * tool contract carried a hardcoded `timeoutMs: 30_000`, and no step raised
 * it, so a `wait: true` plan on a large repo died as
 * "tool 'worktree_gc' timed out after 30000 ms." while the tool was still
 * working. Each such step now declares a `timeout_ms` ceiling of its own,
 * which `run-workflow.ts` hands to `runTool` as the host ceiling of this
 * dispatch (it wins over the contract's).
 *
 * This file loads the REAL shipped WORKFLOW.md (not a fixture of the steps
 * under test) and runs it through `runWorkflow`, recording what the dispatch
 * received, so a step that loses its ceiling, or a runtime that stops
 * forwarding it, fails here.
 */

import { describe, it, expect, vi } from "vitest"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadWorkflowHandle } from "@agentproto/workflow-loader"
import type { DriverHandle } from "@agentproto/driver"
import { compileWorkflow, runWorkflow } from "@agentproto/workflow-runtime"
import type { RunStep, ToolStep } from "@agentproto/workflow-runtime"
import type { WorkflowHandle } from "@agentproto/workflow"
import { createDaemonToolRegistry, type DispatchTool } from "../tools/workflow-tool-registry.js"

const WORKFLOW_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "apps",
  "repo-maintenance",
  ".agentproto",
  "workflows",
  "maintain",
  "WORKFLOW.md",
)

const GC_TOOLS = /^(worktree_gc|branch_gc|sandbox_checkpoint_gc)$/

/** The old daemon passthrough contract's ceiling: what the call was cut at. */
const OLD_CONTRACT_CEILING_MS = 30_000

function mcpResult(value: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(value) }] }
}

/** Every compiled tool step whose tool is one of the gc calls, nested bodies included. */
function gcToolSteps(steps: readonly RunStep[], out: ToolStep[] = []): ToolStep[] {
  for (const step of steps) {
    if (step.kind === "tool") {
      if (GC_TOOLS.test(step.tool.id)) out.push(step)
    } else if (step.kind === "map") {
      // A map body is built per item; a body of the unconditional kind does not read the item.
      gcToolSteps([step.body(undefined, 0, { input: {}, item: undefined, steps: {} } as never)], out)
    } else if (step.kind === "loop") {
      gcToolSteps(step.body, out)
    } else if (step.kind === "parallel") {
      for (const branch of step.branches) gcToolSteps(branch.steps, out)
    }
  }
  return out
}

describe("maintain workflow: the long gc calls declare a ceiling above the old 30 s", () => {
  it("picks only worktree_gc, branch_gc and sandbox_checkpoint_gc, and gives every one of their steps a ceiling", async () => {
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    const dispatchTool: DispatchTool = vi.fn(async () => mcpResult({}))
    const compiled = compileWorkflow(handle, {
      ...createDaemonToolRegistry(handle, dispatchTool),
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })

    const byTool = new Map<string, Array<{ id: string; timeoutMs: number | undefined }>>()
    for (const step of gcToolSteps(compiled.steps)) {
      const found = byTool.get(step.tool.id) ?? []
      found.push({ id: step.id, timeoutMs: step.timeoutMs })
      byTool.set(step.tool.id, found)
    }
    expect([...byTool.keys()].sort()).toEqual(["branch_gc", "sandbox_checkpoint_gc", "worktree_gc"])
    for (const [tool, steps] of byTool) {
      for (const step of steps) {
        expect({ tool, step: step.id, above: (step.timeoutMs ?? 0) > OLD_CONTRACT_CEILING_MS }).toEqual({
          tool,
          step: step.id,
          above: true,
        })
      }
    }
    expect({ worktree: byTool.get("worktree_gc")!.map(s => s.id) }).toMatchObject({
      worktree: expect.arrayContaining(["worktreeGcPlan", "worktreeGcApply"]),
    })
  })

  // Drives the PRODUCTION path: the real workflow's own `worktreeGcPlan` step (as
  // the shipped manifest declares it), through `runWorkflow` into the daemon's
  // passthrough contract (which still carries the old 30 s), out to a driver that
  // records the ceiling `runTool` gave it. The full workflow is not run here: its
  // review fan-out spawns agents. The driver never answers, so the run is
  // cancelled as soon as the call is in flight: the plan is slow past 30 s, and
  // nothing here waits that long.
  it("passes the step's ceiling to the worktree_gc dispatch, over the contract's 30 s", async () => {
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
    // The manifest's own declaration of the step (the entry graph is the source of
    // truth for the run; the manifest mirrors it).
    const declared = handle.steps.find(s => s.id === "worktreeGcPlan") as unknown as {
      kind: "tool"
      id: string
      tool: string
      inputs: Record<string, unknown>
      timeout_ms?: number
    }
    expect(declared.timeout_ms).toBeGreaterThan(OLD_CONTRACT_CEILING_MS)

    const dispatchTool: DispatchTool = vi.fn(async () => mcpResult({ mode: "plan", plan: {} }))
    const registry = createDaemonToolRegistry(handle, dispatchTool)
    // The passthrough contract the daemon builds still carries the old 30 s ceiling;
    // the step's own ceiling has to beat it.
    const contract = (registry.tools as Record<string, ToolStep["tool"]>)["worktree_gc"]!
    expect(contract.timeoutMs).toBe(OLD_CONTRACT_CEILING_MS)

    const deadlines: Array<number | undefined> = []
    const catchAll = registry.candidates[0] as DriverHandle
    const driver: DriverHandle = {
      ...catchAll,
      execute: {
        ...catchAll.execute,
        worktree_gc: (...args: Parameters<NonNullable<DriverHandle["execute"][string]>>) => {
          deadlines.push(args[0].deadlineMs)
          return new Promise(() => {})
        },
      },
    }
    const workflow = {
      id: "maintain-plan-only",
      description: "The maintain workflow's worktree gc plan step, alone.",
      steps: [{ kind: "tool", id: declared.id, tool: declared.tool, inputs: declared.inputs, timeout_ms: declared.timeout_ms }],
    } as unknown as WorkflowHandle
    // Compiles the manifest's OWN step (tool ref, inputs, timeout_ms) against the
    // daemon registry, exactly as the run does, then runs it.
    const compiled = compileWorkflow(workflow, {
      ...registry,
      tools: { ...(registry.tools as Record<string, ToolStep["tool"]>), worktree_gc: contract },
      candidates: [driver],
    })

    const controller = new AbortController()
    const run = runWorkflow({ workflow: compiled, input: { repoRoot: "/repo" }, signal: controller.signal })
    // As soon as the call is in flight, read the ceiling it was given and stop.
    for (let i = 0; i < 200 && deadlines.length === 0; i++) await new Promise(r => setTimeout(r, 25))
    controller.abort(new Error("test done"))
    await Promise.race([run.catch(() => undefined), new Promise(r => setTimeout(r, 3_000))])

    // The ceiling the step declared is the host ceiling of the dispatch, unchanged.
    expect(deadlines[0]).toBe(declared.timeout_ms)
  }, 20_000)
})
