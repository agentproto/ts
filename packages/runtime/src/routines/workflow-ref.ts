/**
 * AIP-41 target workflow resolution, shared by workspace, app and agent-card routines.
 */

import { dirname, resolve } from "node:path"
import { resolveWorkflow, type WorkflowRegistry } from "@agentproto/workflow/registry"
import { RoutineError } from "./routine-error.js"

export interface WorkflowRefOptions {
  /** A ref starting with `./` or `../` is relative to the routine's own folder. */
  routineDir?: string
  /** A bare id looks in the owner's bundled workflows first. */
  bundledWorkflows?: readonly { id: string; path: string }[]
  registry?: () => WorkflowRegistry
  registryOwner?: { appId: string } | { workspace: string; includeCreated: boolean }
}

export function resolveWorkflowRef(ref: string, opts: WorkflowRefOptions, routineId?: string): string {
  const name = routineId ? `routine '${routineId}'` : "routine"
  const unresolved = (reason: string): never => {
    throw new RoutineError("ROUTINE_UNRESOLVED", `routine_ref_unresolvable: ${name} ref '${ref}' ${reason}`)
  }
  if (ref.startsWith("./") || ref.startsWith("../")) {
    if (!opts.routineDir) return unresolved("is relative but the routine's folder is unknown.")
    return resolve(opts.routineDir, ref)
  }
  if (/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(ref)) {
    const bundled = opts.bundledWorkflows?.filter(w => w.id === ref) ?? []
    if (bundled.length > 1) return unresolved(`is ambiguous; candidates: ${bundled.map(w => w.path).join(", ")}.`)
    if (bundled[0]) return bundled[0].path
  }

  const owner = opts.registryOwner
  if (!owner || !opts.registry) return unresolved("cannot be resolved by this host (no registry).")
  const definitions = opts.registry().definitions.filter(d => {
    if ("appId" in owner) return d.scope === "app" && d.owner === owner.appId
    if (d.scope === "created") return owner.includeCreated
    const root = resolve(dirname(d.path), "..")
    return d.scope === "workspace" &&
      (root === resolve(owner.workspace, ".workflows") || root === resolve(owner.workspace, ".agentproto", "workflows"))
  })

  let lookup = ref
  if ("appId" in owner && owner.appId.includes("/")) {
    // The global registry's qualified-ref grammar has one slash; scoped app
    // IDs have their own slash. Within a single app, its workflow id is enough.
    const prefix = `app:${owner.appId}/`
    if (ref.startsWith(prefix)) lookup = ref.slice(prefix.length)
    for (const [index, d] of definitions.entries()) {
      if (d.status === "ok") definitions[index] = { ...d, addressable: true, ref: `${prefix}${d.id}` }
    }
  }
  const result = resolveWorkflow({ definitions }, lookup)
  if (!result.ok) {
    if (result.reason === "ambiguous") return unresolved(`is ambiguous; candidates: ${result.candidates.join(", ")}.`)
    if (result.reason === "invalid_ref") return unresolved("is not a valid workflow registry ref.")
    return unresolved("was not found in the owner's workflow registry.")
  }
  if (result.definition.status === "error") return unresolved(`points to an invalid workflow: ${result.definition.error}`)
  return result.definition.path
}
