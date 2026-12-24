/**
 * AIP-41 "Target resolution" for a routine's `target.workflow.ref`: one function,
 * shared by workspace, app and agent-card routines.
 */

import { resolve } from "node:path"

export interface WorkflowRefOptions {
  /** The routine's own folder: a `ref` starting with `./` or `../` is a path to a
   *  WORKFLOW.md relative to it (AIP-41 target resolution). */
  routineDir?: string
  /** Workflows the owner bundles (an app's, or the ones a card declares in `workflows`):
   *  a bare `ref` id names one of them. Absent for a workspace routine. */
  bundledWorkflows?: readonly { id: string; path: string }[]
}

/** A bundled workflow id, then a relative path, else a registry address (not resolvable here).
 *  Never "unsupported": the typed error. */
export function resolveWorkflowRef(ref: string, opts: WorkflowRefOptions, routineId?: string): string {
  const name = routineId ? `routine '${routineId}'` : "routine"
  if (ref.startsWith("./") || ref.startsWith("../")) {
    if (!opts.routineDir) {
      throw new Error(`routine_ref_unresolvable: ${name} ref '${ref}' is relative but the routine's folder is unknown.`)
    }
    return resolve(opts.routineDir, ref)
  }
  if (opts.bundledWorkflows && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(ref)) {
    const bundled = opts.bundledWorkflows.find(b => b.id === ref)
    if (!bundled) {
      throw new Error(`routine_ref_unresolvable: ${name} ref '${ref}' is not one of the workflows bundled with its owner (app or agent card).`)
    }
    return bundled.path
  }
  throw new Error(`routine_ref_unresolvable: ${name} ref '${ref}' cannot be resolved by this host (no registry).`)
}
