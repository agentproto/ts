/**
 * One reference workflow shared by every workflow adapter's integration test
 * (`@agentproto/workflow-mastra` and `@agentproto/workflow-ai-sdk`).
 *
 * It is authored in TypeScript with `defineWorkflow` and compiled with
 * `compileWorkflow`, so it exercises the same authoring path a TS app uses.
 * The one exception is the `pipeline` step: a pipeline has no manifest
 * counterpart in the AIP-15 step union (see `@agentproto/workflow`'s `Step`),
 * so it is appended as a runtime step after compiling the manifest part. That
 * still gives every adapter the exact same `RuntimeWorkflow` value.
 *
 * Everything here is deterministic. The tool does local arithmetic, the agent
 * host is an in-memory stub that never spawns a process, and the gate runs the
 * current Node binary with a `process.exit(0)` snippet. No network, no model.
 */

import { defineWorkflow } from "@agentproto/workflow"
import { defineDriver, implementTool } from "@agentproto/driver"
import { defineTool } from "@agentproto/tool"
import { z } from "zod"
import { compileWorkflow } from "../../compile-workflow.js"
import type {
  AgentSessionHost,
  Bindings,
  PipelineStep,
  RunStep,
  RuntimeWorkflow,
} from "../../types.js"

/** Counts dispatches so a test can prove a step actually ran. Reset it before
 *  each run. */
export const referenceCounters = {
  tallyCalls: 0,
}

export const tallyTool = defineTool({
  id: "demo.tally",
  description: "Sum a list of numbers.",
  inputSchema: z.object({ values: z.array(z.number()) }),
  outputSchema: z.object({ total: z.number() }),
})

export const tallyDriver = defineDriver({
  id: "demo-tally",
  name: "Tally",
  description: "Deterministic local arithmetic, no I/O.",
  kind: "builtin",
  implements: [{ tool: tallyTool.id, version: "0.1.0" }],
  implementations: [
    implementTool(tallyTool, ({ input }) => {
      referenceCounters.tallyCalls += 1
      return { total: input.values.reduce((sum, n) => sum + n, 0) }
    }),
  ],
})

/** The manifest-expressible part of the reference: tool, agent, approval,
 *  suspend and gate, in that order. */
const referenceHandle = defineWorkflow({
  name: "Reference workflow",
  id: "reference-workflow",
  description: "Deterministic reference workflow shared by the workflow adapter integration tests.",
  version: "0.1.0",
  inputs: {},
  outputs: {},
  steps: [
    {
      id: "gather",
      kind: "tool",
      tool: "demo.tally",
      inputs: { values: "$input.values" },
    },
    {
      id: "draft",
      kind: "agent",
      adapter: "mock",
      prompt: "Draft a short note about the tally.",
    },
    {
      id: "review",
      kind: "approval",
      prompt: "Publish the draft?",
      approvers: [{ role: "editor" }],
    },
    {
      id: "pause",
      kind: "suspend",
      resume: { on: ["editor.ready"] },
    },
    {
      id: "check",
      kind: "gate",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
    },
  ],
})

const compiled = compileWorkflow(referenceHandle, {
  tools: { [tallyTool.id]: tallyTool },
  candidates: [tallyDriver],
})

/**
 * The `pipeline` step a manifest cannot express. It doubles every item of
 * `input.values` through a pure transform, so its output is deterministic.
 */
const fanOut: PipelineStep = {
  kind: "pipeline",
  id: "fan",
  over: (bindings: Bindings) => (bindings.input as { values: number[] }).values,
  stages: [
    (): RunStep => ({
      kind: "transform",
      id: "scale",
      compute: (bindings: Bindings) => (bindings.item as number) * 2,
    }),
  ],
}

/** The one reference workflow: tool, agent, approval, suspend, gate, pipeline. */
export const referenceWorkflow: RuntimeWorkflow = {
  ...compiled,
  steps: [...compiled.steps, fanOut],
}

/** The same workflow minus the given top-level kinds, used to reach the parts
 *  an adapter can actually project. Every step in this reference is top level,
 *  so a shallow filter is exact. */
export function withoutKinds(
  workflow: RuntimeWorkflow,
  kinds: readonly RunStep["kind"][],
): RuntimeWorkflow {
  const excluded = new Set(kinds)
  return { ...workflow, steps: workflow.steps.filter((step) => !excluded.has(step.kind)) }
}

export interface ReferenceAgentHost extends AgentSessionHost {
  /** Every prompt the workflow sent, in order. */
  prompts: string[]
  /** How many sessions were spawned. */
  spawns: number
}

/** A deterministic in-memory agent host. No process, no model: every turn
 *  returns the same final message. */
export function createReferenceAgentHost(): ReferenceAgentHost {
  const host: ReferenceAgentHost = {
    prompts: [],
    spawns: 0,
    async spawn() {
      host.spawns += 1
      return `sess_reference_${host.spawns}`
    },
    async sendPromptAndWait(_sessionId, prompt) {
      host.prompts.push(prompt)
    },
    resolveByLabel() {
      return undefined
    },
    async readFinalMessage() {
      return "draft ready"
    },
  }
  return host
}
