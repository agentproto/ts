/**
 * Shared read-only logic behind `workflow_definition_list` / `workflow_definition_get`
 * (MCP) and `GET /workflow-definitions[/:ref]` (HTTP). Both surfaces scan the
 * daemon's workflow sources on every call (bounded, nothing persisted) and
 * never write, import an `entry.mjs` or start anything.
 */

import { readFileSync } from "node:fs"
import { paginate, type PageParams } from "@agentproto/tool"
import { parseWorkflowManifest, workflowFromManifest } from "@agentproto/workflow/manifest"
import { resolveWorkflow, type WorkflowDefinition, type WorkflowScope } from "@agentproto/workflow/registry"
import { appOfCaller } from "../apps/session-refusals/refusal.js"
import { scanDaemonWorkflows, type WorkflowSourcesDeps } from "./sources.js"

export interface DefinitionListParams extends PageParams {
  scope?: WorkflowScope
}

export interface DefinitionGetParams {
  validate?: boolean
  full?: boolean
}

export type DefinitionLookup =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; error: "not_found" | "ambiguous" | "invalid_ref"; ref: string; candidates: string[] }

/** The compact row: no absolute path (it comes back with `full: true`). */
export function compactDefinition(d: WorkflowDefinition): Record<string, unknown> {
  return {
    ...(d.ref !== undefined ? { ref: d.ref } : {}),
    id: d.id,
    scope: d.scope,
    ...(d.owner !== undefined ? { owner: d.owner } : {}),
    status: d.status,
    addressable: d.addressable,
    ...(d.name !== undefined ? { name: d.name } : {}),
    ...(d.description !== undefined ? { description: d.description } : {}),
    ...(d.version !== undefined ? { version: d.version } : {}),
    ...(d.error !== undefined ? { error: d.error } : {}),
    ...(d.shadowed.length > 0 ? { shadowed: d.shadowed.map(s => s.ref) } : {}),
  }
}

/** A session of an app only sees the definitions of its own app. */
function visibleDefinitions(sources: WorkflowSourcesDeps, callerSessionId: string | undefined): WorkflowDefinition[] {
  const all = scanDaemonWorkflows(sources).definitions
  const own = appOfCaller(callerSessionId)
  return own === undefined ? [...all] : all.filter(d => d.scope === "app" && d.owner === own.appId)
}

/**
 * `workflow_definition_list` JSON, with the shared pagination/compact/fields
 * semantics. Same input shape as the MCP tool and the HTTP query string.
 */
export function listWorkflowDefinitions(
  sources: WorkflowSourcesDeps,
  callerSessionId: string | undefined,
  params: DefinitionListParams,
): Record<string, unknown> {
  const items = visibleDefinitions(sources, callerSessionId).filter(d => params.scope === undefined || d.scope === params.scope)
  const full = params.full === true
  const compact = full ? false : params.compact !== false
  const projectRows = compact && (params.fields === undefined || params.compact === true)
  const render = (rows: readonly WorkflowDefinition[]): object[] => {
    const projected: object[] = projectRows ? rows.map(compactDefinition) : [...rows]
    const fields = params.fields
    return fields === undefined
      ? projected
      : projected.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => fields.includes(key))))
  }
  if (params.limit !== undefined || params.cursor !== undefined) {
    const page = paginate(items, params, { maxLimit: 200, keyOf: d => d.ref ?? null })
    return { ...page, items: render(page.items) }
  }
  return { items: render(items) }
}

/**
 * `workflow_definition_get` JSON. A failed lookup is data (`ok: false`) so the
 * MCP tool can surface it and the HTTP route can map it to a status code.
 */
export function lookupWorkflowDefinition(
  sources: WorkflowSourcesDeps,
  callerSessionId: string | undefined,
  ref: string,
  opts: DefinitionGetParams = {},
): DefinitionLookup {
  const resolved = resolveWorkflow({ definitions: visibleDefinitions(sources, callerSessionId) }, ref)
  if (!resolved.ok) return { ok: false, error: resolved.reason, ref: resolved.ref, candidates: resolved.candidates }
  const def = resolved.definition
  const summary = { ...compactDefinition(def), ...(opts.full === true ? { path: def.path } : {}) }
  if (def.status === "error") return { ok: true, body: { definition: summary } }
  let manifest
  try {
    manifest = parseWorkflowManifest(readFileSync(def.path, "utf8"))
  } catch (e) {
    return {
      ok: true,
      body: { definition: { ...summary, status: "error", error: e instanceof Error ? e.message : String(e) } },
    }
  }
  const fm = manifest.frontmatter
  const steps = (fm.steps as Array<{ id?: unknown; kind?: unknown }>).map(s => ({ id: s.id, kind: s.kind }))
  let loadError: string | undefined
  if (opts.validate === true) {
    try {
      workflowFromManifest(manifest)
    } catch (e) {
      loadError = e instanceof Error ? e.message : String(e)
    }
  }
  return {
    ok: true,
    body: {
      definition: summary,
      inputs: fm.inputs,
      outputs: fm.outputs,
      steps,
      triggers: fm.triggers,
      routines: fm.routines,
      warnings: manifest.warnings,
      ...(loadError !== undefined ? { loadError } : {}),
    },
  }
}
