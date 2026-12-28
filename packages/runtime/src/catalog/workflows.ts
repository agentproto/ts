/**
 * Workflow half of the capability catalogue: the definitions found by the
 * same bounded, read-only scan as `workflow_definition_list` (installed apps,
 * registered workspaces and the daemon home), projected as catalogue items.
 * No `entry.mjs` is imported and nothing is written or started.
 */

import type { WorkflowDefinition } from "@agentproto/workflow/registry"
import { scanDaemonWorkflows, type WorkflowSourcesDeps } from "../workflows/sources.js"
import type { CapabilityItem } from "./types.js"

export function buildWorkflowCatalog(sources: WorkflowSourcesDeps, full: boolean): CapabilityItem[] {
  const registry = scanDaemonWorkflows(sources)
  return registry.definitions.map(definition => workflowItem(definition, full))
}

function workflowItem(def: WorkflowDefinition, full: boolean): CapabilityItem {
  const refKey = def.ref ?? `${def.scope}:${def.owner ?? ""}:${def.id}`
  const scope = def.scope === "app" ? "app" : def.scope === "workspace" ? "workspace" : "daemon"
  const fullPath = full ? { path: def.path } : {}
  return {
    key: `workflow:${encodeURIComponent(refKey)}`,
    kind: "workflow",
    ref: {
      kind: "workflow",
      id: def.id,
      scope: def.scope,
      ...(def.ref !== undefined ? { ref: def.ref } : {}),
      ...(def.owner !== undefined ? { owner: def.owner } : {}),
      addressable: def.addressable,
    },
    name: def.name ?? def.id,
    ...(def.description !== undefined ? { description: def.description } : {}),
    ...(def.version !== undefined ? { version: def.version } : {}),
    source: {
      scope,
      ...(def.owner !== undefined ? { ownerId: def.owner } : {}),
      ...fullPath,
      origin: "manifest",
    },
    status: {
      state: def.status === "ok" ? "valid" : "invalid",
      ...(def.error !== undefined ? { reason: def.error } : {}),
    },
    relations: [],
    details: {
      id: def.id,
      ...(def.ref !== undefined ? { ref: def.ref } : {}),
      scope: def.scope,
      ...(def.owner !== undefined ? { owner: def.owner } : {}),
      addressable: def.addressable,
      runtimeChecked: false,
      ...(def.shadowed.length > 0 ? { shadowed: def.shadowed.map(s => s.ref) } : {}),
      ...fullPath,
    },
  }
}
