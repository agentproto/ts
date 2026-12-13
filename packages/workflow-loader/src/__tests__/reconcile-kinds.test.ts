/**
 * reconcileEntry, one case per step kind: a manifest that mirrors the entry's
 * graph passes; a step present on only one side is rejected and named.
 */

import { describe, it, expect } from "vitest"
import type { WorkflowHandle } from "@agentproto/workflow"
import type { WorkflowManifest } from "@agentproto/workflow/manifest"
import { reconcileEntry, WorkflowReconcileError } from "../index.js"

const KINDS = [
  "tool",
  "branch",
  "parallel",
  "suspend",
  "approval",
  "map",
  "loop",
  "subworkflow",
  "agent",
  "gate",
] as const

const manifestOf = (steps: { id: string; kind: string }[]): WorkflowManifest =>
  ({ frontmatter: { id: "wf", steps }, body: "", warnings: [] }) as unknown as WorkflowManifest

const handleOf = (steps: { id: string; kind: string }[]): WorkflowHandle =>
  ({ id: "wf", steps }) as unknown as WorkflowHandle

const first = { id: "first", kind: "tool" }

describe.each(KINDS)("reconcileEntry, step kind '%s'", (kind) => {
  const step = { id: "subject", kind }

  it("accepts a manifest that mirrors the entry", () => {
    expect(() => reconcileEntry(manifestOf([first, step]), handleOf([first, step]))).not.toThrow()
  })

  it("rejects a step present only in the manifest", () => {
    expect(() => reconcileEntry(manifestOf([first, step]), handleOf([first]))).toThrow(
      new RegExp(`step 'subject:${kind}' is only in the manifest`),
    )
  })

  it("rejects a step present only in the entry", () => {
    expect(() => reconcileEntry(manifestOf([first]), handleOf([first, step]))).toThrow(
      new RegExp(`step 'subject:${kind}' is only in the entry`),
    )
  })

  it("rejects the same id declared with another kind", () => {
    const other = { id: "subject", kind: kind === "tool" ? "gate" : "tool" }
    expect(() => reconcileEntry(manifestOf([first, step]), handleOf([first, other]))).toThrow(
      WorkflowReconcileError,
    )
  })
})
