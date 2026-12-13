/**
 * AIP-15 orchestration-only manifest: a WORKFLOW.md carries no execution
 * context. `entry`, `runtime`, `requires` are deprecated aliases (accepted,
 * with a warning); `code`, `run`, `runner`, `secrets`, `network` are rejected
 * with a pointer to the DRIVER. Also round-trips every step kind through
 * defineWorkflow → WORKFLOW.md → parse.
 */

import { describe, it, expect } from "vitest"
import matter from "gray-matter"
import { defineWorkflow } from "../define-workflow.js"
import { parseWorkflowManifest, workflowFromManifest } from "../manifest/index.js"
import type { WorkflowDefinition } from "../types.js"

const HEAD = [
  "name: Demo",
  "id: demo-flow",
  "description: A demo workflow.",
  "version: 0.1.0",
  "inputs: {}",
  "outputs: {}",
]
const STEPS = ["steps:", "  - id: s", "    kind: tool", "    tool: demo.echo"]

const manifest = (extra: string[] = []): string =>
  ["---", ...HEAD, ...extra, ...STEPS, "---", "", "Body."].join("\n")

describe("parseWorkflowManifest: orchestration-only fields", () => {
  it("accepts a manifest without entry, runtime or requires, with no warning", () => {
    const m = parseWorkflowManifest(manifest())
    expect(m.frontmatter.id).toBe("demo-flow")
    expect(m.warnings).toEqual([])
  })

  it.each([
    ["entry", ["entry: ./entry.mjs"]],
    ["runtime", ["runtime:", "  engine: subprocess"]],
    ["requires", ["requires:", "  network: [example.test]"]],
  ])("accepts deprecated '%s' and warns where to move it", (field, lines) => {
    const m = parseWorkflowManifest(manifest(lines))
    expect(m.warnings).toHaveLength(1)
    expect(m.warnings[0]).toContain(`'${field}' is deprecated`)
    if (field !== "entry") expect(m.warnings[0]).toContain("DRIVER")
  })

  it("says where every deprecated 'requires' key goes", () => {
    const m = parseWorkflowManifest(
      manifest(["requires:", "  fs.read: [in]", "  fs.write: [out]", "  tools: [demo.echo]"]),
    )
    expect(m.warnings[0]).toMatch(/inputsFiles.*outputsFiles.*drop tools/s)
  })

  it.each([
    ["run", ["run: ./run.ts"], "driver.run"],
    ["code", ["code: ./code"], "driver.code"],
    ["runner", ["runner:", "  engine: sandbox"], "driver.runner"],
    ["secrets", ["secrets:", "  - API_TOKEN"], "driver.auth.ref"],
    ["network", ["network:", "  egress: [example.test]"], "driver.network.egress"],
  ])("rejects manifest-level '%s' and says where it goes", (field, lines, target) => {
    expect(() => parseWorkflowManifest(manifest(lines))).toThrow(
      new RegExp(`'${field}' is not allowed.*${target.replace(/\./g, "\\.")}`),
    )
  })

  it("rejects the removed fields in defineWorkflow too", () => {
    const def = {
      name: "Demo",
      id: "demo-flow",
      description: "A demo workflow.",
      version: "0.1.0",
      inputs: {},
      outputs: {},
      steps: [{ id: "s", kind: "tool", tool: "demo.echo" }],
      secrets: ["API_TOKEN"],
    } as unknown as WorkflowDefinition
    expect(() => defineWorkflow(def)).toThrow(/'secrets' is not allowed.*driver\.auth\.ref/)
  })
})

type Step = WorkflowDefinition["steps"][number]

const STEP_BY_KIND: Record<string, Step> = {
  tool: { id: "s", kind: "tool", tool: "demo.echo", inputs: { text: "$input.text" } },
  branch: {
    id: "s",
    kind: "branch",
    branches: [{ when: "$input.flag", next: "s" }],
    default: "s",
  },
  parallel: {
    id: "s",
    kind: "parallel",
    branches: [
      { id: "left", steps: [{ id: "l1", kind: "tool", tool: "demo.echo" }] },
      { id: "right", steps: [{ id: "r1", kind: "tool", tool: "demo.echo" }] },
    ],
  },
  suspend: { id: "s", kind: "suspend", resume: { on: ["demo.event"], timeout_ms: 1000 } },
  approval: {
    id: "s",
    kind: "approval",
    prompt: "Ship it?",
    approvers: [{ role: "reviewer" }],
  },
  map: {
    id: "s",
    kind: "map",
    over: "$input.items",
    steps: [{ id: "inner", kind: "tool", tool: "demo.echo" }],
  },
  loop: {
    id: "s",
    kind: "loop",
    while: "$input.again",
    max_iterations: 3,
    steps: [{ id: "inner", kind: "tool", tool: "demo.echo" }],
  },
  subworkflow: { id: "s", kind: "subworkflow", workflow: "child-flow" },
  agent: { id: "s", kind: "agent", prompt: "Summarize the input." },
  gate: { id: "s", kind: "gate", command: "echo ok" },
} as unknown as Record<string, Step>

describe("defineWorkflow → WORKFLOW.md → parse round trip", () => {
  it.each(Object.keys(STEP_BY_KIND))("keeps the step graph for kind '%s'", (kind) => {
    const def = {
      name: "Round trip",
      id: `round-trip-${kind}`,
      description: `Round trip of a ${kind} step.`,
      version: "0.1.0",
      inputs: {},
      outputs: {},
      steps: [STEP_BY_KIND[kind]!],
    } as WorkflowDefinition
    const handle = defineWorkflow(def)

    const emitted = matter.stringify("Body.\n", JSON.parse(JSON.stringify(handle)))
    const parsed = parseWorkflowManifest(emitted)
    expect(parsed.warnings).toEqual([])
    const reloaded = workflowFromManifest(parsed)

    expect(reloaded.id).toBe(handle.id)
    expect(reloaded.steps).toEqual(handle.steps)
  })
})
