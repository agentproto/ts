import { type IncomingMessage, type ServerResponse } from "node:http"
import { listWorkflowDefinitions, lookupWorkflowDefinition, type DefinitionGetParams, type DefinitionListParams } from "../../workflows/definition-read.js"
import type { WorkflowScope } from "@agentproto/workflow/registry"
import type { WorkflowSourcesDeps } from "../../workflows/sources.js"

/**
 * Workflow definition routes — read-only HTTP twins of the MCP
 * `workflow_definition_list` / `workflow_definition_get` tools, sharing their
 * scan and JSON shape (`definition-read.ts`):
 *
 *   GET /workflow-definitions?scope=&limit=&cursor=&full=&compact=&fields=
 *   GET /workflow-definitions/:ref?validate=&full=
 *
 * `/workflow-definitions` is distinct from `/workflows` (which lists and drives
 * runs). Nothing is written, imported or started.
 */

const SCOPES: readonly WorkflowScope[] = ["workspace", "app", "created"]

class QueryError extends Error {}

function parseBoolean(params: URLSearchParams, name: string): boolean | undefined {
  const raw = params.get(name)
  if (raw === null) return undefined
  if (raw === "true") return true
  if (raw === "false") return false
  throw new QueryError(`${name} must be "true" or "false"`)
}

export async function handleWorkflowDefinitions(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  sources: WorkflowSourcesDeps,
): Promise<boolean> {
  if (req.method !== "GET") return false
  if (path !== "/workflow-definitions" && !path.startsWith("/workflow-definitions/")) return false

  const json = (status: number, body: unknown): boolean => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
    return true
  }
  const query = new URL(req.url ?? "/", "http://localhost").searchParams

  try {
    if (path === "/workflow-definitions") {
      const listParams: DefinitionListParams = {}
      const scope = query.get("scope")
      if (scope !== null) {
        if (!(SCOPES as readonly string[]).includes(scope)) {
          throw new QueryError(`scope must be one of ${SCOPES.join(", ")}`)
        }
        listParams.scope = scope as WorkflowScope
      }
      const limitRaw = query.get("limit")
      if (limitRaw !== null) {
        const limit = Number(limitRaw)
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new QueryError("limit must be an integer from 1 to 200")
        listParams.limit = limit
      }
      const cursor = query.get("cursor")
      if (cursor !== null) listParams.cursor = cursor
      const full = parseBoolean(query, "full")
      if (full !== undefined) listParams.full = full
      const compact = parseBoolean(query, "compact")
      if (compact !== undefined) listParams.compact = compact
      const fields = query.get("fields")
      if (fields !== null) listParams.fields = fields.split(",").filter(s => s.length > 0)
      return json(200, listWorkflowDefinitions(sources, undefined, listParams))
    }

    const match = path.match(/^\/workflow-definitions\/(.+)$/)
    if (!match) return false
    let ref: string
    try {
      ref = decodeURIComponent(match[1] ?? "")
    } catch {
      throw new QueryError("ref is not valid URL encoding")
    }
    const getParams: DefinitionGetParams = {}
    const validate = parseBoolean(query, "validate")
    if (validate !== undefined) getParams.validate = validate
    const full = parseBoolean(query, "full")
    if (full !== undefined) getParams.full = full
    const result = lookupWorkflowDefinition(sources, undefined, ref, getParams)
    if (!result.ok) {
      const status = result.error === "not_found" ? 404 : result.error === "ambiguous" ? 409 : 400
      return json(status, { error: result.error, ref: result.ref, candidates: result.candidates })
    }
    return json(200, result.body)
  } catch (err) {
    if (err instanceof QueryError) return json(400, { error: "invalid_query", message: err.message })
    throw err
  }
}
