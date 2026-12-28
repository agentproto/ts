/**
 * MCP tools that read workflow DEFINITIONS (not runs): `workflow_definition_list`
 * and `workflow_definition_get`. They scan the daemon's workflow sources on every
 * call (bounded, nothing persisted) and never write, import an `entry.mjs` or
 * start anything. `workflow_list` keeps listing runs.
 */

import { readFileSync } from "node:fs"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { catchErrors, paginated } from "@agentproto/tool"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import { parseWorkflowManifest, workflowFromManifest } from "@agentproto/workflow/manifest"
import { resolveWorkflow, type WorkflowDefinition } from "@agentproto/workflow/registry"
import { pageParamsShape } from "../tools/tool-envelope.js"
import { appOfCaller } from "../apps/session-refusals/refusal.js"
import { scanDaemonWorkflows, type WorkflowSourcesDeps } from "./sources.js"

export interface RegisterWorkflowDefinitionToolsOptions {
  sources: WorkflowSourcesDeps
  callerSessionId?: string
}

/** The compact row: no absolute path (it comes back with `full: true`). */
function compactDefinition(d: WorkflowDefinition): object {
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
function visibleTo(callerSessionId: string | undefined, defs: readonly WorkflowDefinition[]): WorkflowDefinition[] {
  const own = appOfCaller(callerSessionId)
  return own === undefined ? [...defs] : defs.filter(d => d.scope === "app" && d.owner === own.appId)
}

export function registerWorkflowDefinitionTools(server: McpServer, opts: RegisterWorkflowDefinitionToolsOptions): void {
  const { sources, callerSessionId } = opts
  const registry = () => {
    const all = scanDaemonWorkflows(sources)
    return { definitions: visibleTo(callerSessionId, all.definitions) }
  }

  const listSchema = z.object({
    scope: z.enum(["workspace", "app", "created"]).optional().describe("Only the definitions of this scope."),
    ...pageParamsShape,
  })
  type ListInput = z.infer<typeof listSchema>

  registerBuiltinTool<ListInput, WorkflowDefinition[]>(server, {
    id: "workflow_definition_list",
    description:
      "List the WORKFLOW.md definitions the daemon knows (not runs: that is `workflow_list`): those of registered workspaces " +
      "(`.workflows/`, `.agentproto/workflows/`), of installed apps and of the daemon home. Each row has a qualified `ref` " +
      "(`ws:<slug>/<id>`, `app:<appId>/<id>`, `created:<id>`), its scope, status (`ok` or `error` with the reason) and the refs it " +
      "`shadowed` (a bare id resolves workspace > app > created). A folder-derived entry whose id cannot form a valid ref is " +
      "listed with `status: \"error\"`, `addressable: false` and no `ref`. Read-only; absolute paths only with `full: true`.",
    inputSchema: listSchema,
    handler: async input => registry().definitions.filter(d => input.scope === undefined || d.scope === input.scope),
    transformers: [catchErrors(), paginated({ project: compactDefinition, keyOf: d => d.ref ?? null, maxLimit: 200 })],
  })

  const getSchema = z.object({
    ref: z.string().min(1).describe("A bare id or a qualified ref (`ws:<slug>/<id>`, `app:<appId>/<id>`, `created:<id>`)."),
    validate: z
      .boolean()
      .optional()
      .describe("Also build the workflow from its manifest (no `entry` module is imported); a failure comes back as `loadError`, not as a tool error."),
    full: z.boolean().optional().describe("Include the absolute path of the WORKFLOW.md."),
  })
  type GetInput = z.infer<typeof getSchema>

  registerBuiltinTool<GetInput, unknown>(server, {
    id: "workflow_definition_get",
    description:
      "Read one workflow definition by `ref`: its summary, inputs, outputs, steps (id and kind), triggers and routines it declares " +
      "(informational: the daemon does not activate them from here). An unknown ref is `not_found`, a bare id present twice in " +
      "one scope is `ambiguous` with its `candidates`. `validate: true` builds the workflow and reports `loadError` instead of failing.",
    inputSchema: getSchema,
    handler: async input => {
      const resolved = resolveWorkflow(registry(), input.ref)
      if (!resolved.ok) throw new Error(JSON.stringify({ error: resolved.reason, ref: resolved.ref, candidates: resolved.candidates }))
      const def = resolved.definition
      const summary = { ...compactDefinition(def), ...(input.full === true ? { path: def.path } : {}) }
      if (def.status === "error") return { definition: summary }
      let manifest
      try {
        manifest = parseWorkflowManifest(readFileSync(def.path, "utf8"))
      } catch (e) {
        return { definition: { ...summary, status: "error", error: e instanceof Error ? e.message : String(e) } }
      }
      const fm = manifest.frontmatter
      const steps = (fm.steps as Array<{ id?: unknown; kind?: unknown }>).map(s => ({ id: s.id, kind: s.kind }))
      let loadError: string | undefined
      if (input.validate === true) {
        try {
          workflowFromManifest(manifest)
        } catch (e) {
          loadError = e instanceof Error ? e.message : String(e)
        }
      }
      return {
        definition: summary,
        inputs: fm.inputs,
        outputs: fm.outputs,
        steps,
        triggers: fm.triggers,
        routines: fm.routines,
        warnings: manifest.warnings,
        ...(loadError !== undefined ? { loadError } : {}),
      }
    },
    transformers: [catchErrors()],
  })
}
