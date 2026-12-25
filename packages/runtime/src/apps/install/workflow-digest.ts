/**
 * What an installed app declared as each of its workflows, kept as a digest taken at install, so a run can tell the workflow the
 * app sanctioned from a file rewritten in place since.
 *
 * The digest is taken over the loaded workflow (`loadWorkflowHandle`, as a run loads it), not over the file's bytes: the run
 * compares it with the very handle it is about to compile, so a file swapped between the load and the check changes nothing, and
 * what a workflow reads in when it loads (a prompt file, an entry module's steps) is covered as well.
 */

import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { loadWorkflowHandle } from "@agentproto/workflow-loader"
import type { WorkflowHandle } from "@agentproto/workflow"
import type { InstalledApp, InstalledAppRef } from "../registry.js"

/** Stable text of a value: object keys sorted, a function by its source, a cycle refused (no digest is taken then). */
function canonical(value: unknown, open: Set<object>): string {
  if (typeof value === "function") return `fn:${JSON.stringify(value.toString())}`
  if (typeof value === "bigint") return `big:${value.toString()}`
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (value instanceof Date) return `date:${value.toISOString()}`
  if (open.has(value)) throw new Error("cyclic workflow handle")
  open.add(value)
  try {
    if (value instanceof Map) return `map:${canonical([...value.entries()], open)}`
    if (value instanceof Set) return `set:${canonical([...value.values()], open)}`
    if (Array.isArray(value)) return `[${value.map(v => canonical(v, open)).join(",")}]`
    const o = value as Record<string, unknown>
    return `{${Object.keys(o)
      .filter(k => o[k] !== undefined)
      .sort()
      .map(k => `${JSON.stringify(k)}:${canonical(o[k], open)}`)
      .join(",")}}`
  } finally {
    open.delete(value)
  }
}

/** The digest of a loaded workflow (sha256, hex). Throws for a handle it cannot write out stably (a cycle). */
export function workflowDigest(handle: WorkflowHandle): string {
  return createHash("sha256").update(canonical(handle, new Set())).digest("hex")
}

/**
 * The digests of an app's declared workflows, by absolute path, for the install record. A workflow that does not load (or cannot
 * be written out stably) gets none: its runs are then judged as a workflow the session supplied.
 */
export async function declaredWorkflowDigests(refs: readonly InstalledAppRef[]): Promise<{ workflowDigests?: Record<string, string> }> {
  const digests: Record<string, string> = {}
  for (const ref of refs) {
    try {
      digests[resolve(ref.path)] = workflowDigest(await loadWorkflowHandle(ref.path, { onWarning: () => {} }))
    } catch {
      // left out: no allowance for this workflow
    }
  }
  return Object.keys(digests).length > 0 ? { workflowDigests: digests } : {}
}

/**
 * Whether `handle`, loaded from `workflowMdPath`, is the workflow `app` declared there when it was installed: the path is one of
 * its declared workflows and the loaded workflow has the digest recorded at install. A file rewritten since, a workflow added to
 * APP.md without a reinstall, or a record from before digests were kept answers false.
 */
export function isWorkflowAsInstalled(app: Pick<InstalledApp, "workflows" | "workflowDigests">, workflowMdPath: string, handle: WorkflowHandle): boolean {
  const file = resolve(workflowMdPath)
  const recorded = app.workflowDigests?.[file]
  if (recorded === undefined || !app.workflows.some(w => resolve(w.path) === file)) return false
  try {
    return workflowDigest(handle) === recorded
  } catch {
    return false
  }
}
