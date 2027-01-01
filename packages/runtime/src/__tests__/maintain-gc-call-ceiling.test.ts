/**
 * The maintain workflow's long gc calls (worktree_gc, branch_gc,
 * sandbox_checkpoint_gc) used to be cut at 30 s: the daemon's passthrough
 * tool contract carried a hardcoded `timeoutMs: 30_000`, and no step raised
 * it, so a `wait: true` plan on a large repo died as
 * "tool 'worktree_gc' timed out after 30000 ms." while the tool was still
 * working. Each such step now declares a `timeout_ms` ceiling of its own,
 * which the runtime hands this dispatch as `runTool`'s host ceiling (it wins
 * over the contract's).
 *
 * This file loads the REAL shipped WORKFLOW.md (not a fixture of the steps
 * under test) and records what the dispatch received, so a step that loses
 * its ceiling fails here.
 */

import { describe, it, expect, vi } from "vitest"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadWorkflowHandle } from "@agentproto/workflow-loader"
import { runTool, type DriverHandle } from "@agentproto/driver"
import { compileWorkflow } from "@agentproto/workflow-runtime"
import type { Step, ToolStep } from "@agentproto/workflow-runtime"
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
function gcToolSteps(steps: readonly Step[], out: ToolStep[] = []): ToolStep[] {
  for (const step of steps) {
    if (step.kind === "tool") {
      if (GC_TOOLS.test(step.tool.id)) out.push(step)
    } else if (step.kind === "map") {
      // A map body is built per item; a body of the unconditional kind does not read the item.
      gcToolSteps([step.body(undefined, 0, { input: {}, item: undefined, steps: {} })] as readonly Step[], out)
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

  it("hands the step's ceiling to the worktree_gc dispatch as its host ceiling (wait: true)", async () => {
    const handle = await loadWorkflowHandle(WORKFLOW_PATH)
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
          return { mode: "plan", plan: {} }
        },
      },
    }

    const compiled = compileWorkflow(handle, {
      ...registry,
      tools: { ...(registry.tools as Record<string, ToolStep["tool"]>), worktree_gc: contract },
      candidates: [driver],
      agentRefs: { "@agentproto/repo-maintenance-reviewer": { adapter: "mock-agent" } },
    })
    const planStep = gcToolSteps(compiled.steps).find(s => s.id === "worktreeGcPlan")!
    expect(planStep.tool.timeoutMs).toBe(OLD_CONTRACT_CEILING_MS)

    await runTool({
      tool: planStep.tool,
      candidates: planStep.candidates,
      input: { apply: false, wait: true },
      ...(planStep.timeoutMs !== undefined ? { timeoutMs: planStep.timeoutMs } : {}),
    })

    expect(deadlines).toHaveLength(1)
    expect(deadlines[0]).toBeGreaterThan(OLD_CONTRACT_CEILING_MS)
    // The ceiling the step declared survives compilation unchanged.
    const declared = handle.steps.find(s => s.id === "worktreeGcPlan") as unknown as { timeout_ms?: number }
    expect(deadlines[0]).toBe(declared.timeout_ms)
  })
})
