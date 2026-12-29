/**
 * MCP tools that read workflow DEFINITIONS (not runs): `workflow_definition_list`
 * and `workflow_definition_get`. The read logic lives in `definition-read.ts`,
 * shared with `GET /workflow-definitions[/:ref]`. Nothing is persisted, written,
 * imported or started.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { catchErrors } from "@agentproto/tool"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import { pageParamsShape } from "../tools/tool-envelope.js"
import { listWorkflowDefinitions, lookupWorkflowDefinition } from "./definition-read.js"
import type { WorkflowSourcesDeps } from "./sources.js"

export interface RegisterWorkflowDefinitionToolsOptions {
  sources: WorkflowSourcesDeps
  callerSessionId?: string
}

export function registerWorkflowDefinitionTools(server: McpServer, opts: RegisterWorkflowDefinitionToolsOptions): void {
  const { sources, callerSessionId } = opts

  const listSchema = z.object({
    scope: z.enum(["workspace", "app", "created"]).optional().describe("Only the definitions of this scope."),
    ...pageParamsShape,
  })
  type ListInput = z.infer<typeof listSchema>

  registerBuiltinTool<ListInput, unknown>(server, {
    id: "workflow_definition_list",
    description:
      "List the WORKFLOW.md definitions the daemon knows (not runs: that is `workflow_list`): those of registered workspaces " +
      "(`.workflows/`, `.agentproto/workflows/`), of installed apps and of the daemon home. Each row has a qualified `ref` " +
      "(`ws:<slug>/<id>`, `app:<appId>/<id>`, `created:<id>`), its scope, status (`ok` or `error` with the reason) and the refs it " +
      "`shadowed` (a bare id resolves workspace > app > created). A folder-derived entry whose id cannot form a valid ref is " +
      "listed with `status: \"error\"`, `addressable: false` and no `ref`. Read-only; absolute paths only with `full: true`.",
    inputSchema: listSchema,
    handler: async (input: ListInput) => ({
      content: [{ type: "text" as const, text: JSON.stringify(listWorkflowDefinitions(sources, callerSessionId, input)) }],
    }),
    transformers: [catchErrors()],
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
      const result = lookupWorkflowDefinition(sources, callerSessionId, input.ref, {
        ...(input.validate !== undefined ? { validate: input.validate } : {}),
        ...(input.full !== undefined ? { full: input.full } : {}),
      })
      if (!result.ok) throw new Error(JSON.stringify({ error: result.error, ref: result.ref, candidates: result.candidates }))
      return result.body
    },
    transformers: [catchErrors()],
  })
}
