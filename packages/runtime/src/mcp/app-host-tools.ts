/**
 * The MCP Apps host verbs — `mcp_app_ui_index`, `mcp_app_ui_read`,
 * `mcp_app_tool_call` — over `McpAppsHostService` (mcp/apps-host.ts).
 * MCP tools only, no HTTP route: session-chat reaches the daemon through
 * tool calls on its APP.md `ui.tools` allowlist.
 *
 * Every verb answers with its contract shape as JSON text (what
 * session-chat's `callAgentprotoToolJson` unwraps), and never sets the
 * MCP-level `isError`: failures are in-band (`status` / `error`, or the
 * `isError` of the returned `CallToolResult`).
 *
 * Gating: registered on the same root `/mcp` surface as
 * `mcp_imported_call` and, like it, NOT on the scoped orchestrator
 * gateway (orchestrator-gateway.ts `DEFAULT_ORCHESTRATOR_TOOLS`).
 * A call to an imported server is decided like `mcp_imported_call`'s (the
 * import's `allowTools`, then the call guard), on top of the visibility
 * rule below.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { checkDrive, type CheckDriveInput } from "../permissions/drive-gate.js"
import type { SessionsRegistry } from "../sessions/types.js"
import type { McpAppsHostService, McpAppUiIndex, McpAppUiReadError } from "./apps-host.js"

export interface RegisterMcpAppHostToolsOptions {
  service: McpAppsHostService
  /** The session this `/mcp` request comes from, when one does: who the calls are decided for. */
  callerSessionId?: string
  /** The session the request's token was minted for. It may differ from the one claimed: both must pass. */
  credentialSessionId?: string
  /** Where the named session is looked up to check the caller may drive it. Absent: a caller only reaches its own. */
  sessions?: Pick<SessionsRegistry, "get">
  grants?: CheckDriveInput["grants"]
}

function json(value: unknown): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] }
}

export function registerMcpAppHostTools(
  server: McpServer,
  opts: RegisterMcpAppHostToolsOptions
): void {
  const { service, callerSessionId, credentialSessionId, sessions, grants } = opts
  const callers = [...new Set([callerSessionId, credentialSessionId].filter(id => id !== undefined))]
  // Naming a session means using the servers it mounted: that takes the right to drive it.
  const refusalFor = (sessionId: string, tool: string): string | undefined => {
    for (const caller of callers) {
      if (caller === sessionId) continue
      const target = sessions?.get(sessionId)
      if (!sessions || !target) return `${tool}: session "${sessionId}" is not one the calling session may use`
      const gate = checkDrive({ registry: sessions, callerSessionId: caller, target, tool, ...(grants ? { grants } : {}) })
      if (!gate.ok) {
        return (
          `${gate.message} The operator or the session's owner can allow it with agent_set_prompt_policy. That ` +
          `grants lasting control of the session (prompt, stop, restart, use of its servers), and does not open ` +
          `this daemon's own tools under that session's identity.`
        )
      }
    }
    return undefined
  }

  server.tool(
    "mcp_app_ui_index",
    "MCP Apps host: which tools of one MCP server (as a session's harness " +
      "names it, e.g. `acme` in `mcp__acme__…`) declare a UI " +
      "(`_meta.ui.resourceUri`), plus every app-only tool. The server is " +
      "resolved in the session's scope (session config → project → user → " +
      "imports). Returns `{ server, status, tools, appOnlyTools, " +
      "allToolNames, notAppVisibleTools, error?, source?, refused? }`; status is " +
      "ok | unresolved | unreachable | auth_required | refused (the server " +
      "answered 403 to this action; it is reachable, not disconnected). Cached; failures are " +
      "retried at most once a minute. `refused: true` when the calling session " +
      "may not use the named session.",
    {
      sessionId: z.string().min(1).describe("Session whose transcript mentions the server."),
      server: z.string().min(1).describe("Server alias as the harness names it."),
    },
    async input => {
      const error = refusalFor(input.sessionId, "mcp_app_ui_index")
      if (error === undefined) return json(await service.uiIndex(input.sessionId, input.server))
      const empty = { tools: [], appOnlyTools: [], allToolNames: [], notAppVisibleTools: [] }
      return json({ server: input.server, status: "unresolved", refused: true, ...empty, error } satisfies McpAppUiIndex)
    }
  )

  server.tool(
    "mcp_app_ui_read",
    "MCP Apps host: read one `ui://` resource of a server — its HTML and " +
      "`_meta.ui` (csp, permissions, prefersBorder, domain). `resourceUri` " +
      "must be one `mcp_app_ui_index` returned for that server; anything " +
      "else is refused. Returns `{ resourceUri, html, mimeType, csp?, " +
      "permissions?, prefersBorder?, domain? }` or `{ error, status, refused? }` " +
      "(`refused: true` when the calling session may not use the named session).",
    {
      sessionId: z.string().min(1),
      server: z.string().min(1),
      resourceUri: z.string().min(1).describe("A `ui://…` uri from mcp_app_ui_index."),
    },
    async input => {
      const error = refusalFor(input.sessionId, "mcp_app_ui_read")
      if (error !== undefined) return json({ error, status: "unresolved", refused: true } satisfies McpAppUiReadError)
      return json(await service.readUi(input.sessionId, input.server, input.resourceUri))
    }
  )

  server.tool(
    "mcp_app_tool_call",
    "MCP Apps host: a `tools/call` made by an app UI iframe (not by the " +
      "model). `tool` must be a tool of this server whose `_meta.ui." +
      "visibility` doesn't exclude \"app\" (the spec default `[\"model\", " +
      "\"app\"]` applies when unset), or the tool whose transcript card " +
      "hosts the iframe; anything else is refused. The call is recorded " +
      "on the session as " +
      "`kind: \"mcp_app_tool_call\"`. Returns the upstream `CallToolResult` " +
      "verbatim, or `{ isError: true, content: [{ type: \"text\", text }] }`.",
    {
      sessionId: z.string().min(1),
      server: z.string().min(1),
      tool: z.string().min(1).describe("Upstream tool name (not namespaced)."),
      args: z.record(z.string(), z.unknown()).optional().describe("Tool arguments. Default {}."),
      originToolCallId: z
        .string()
        .min(1)
        .describe("Transcript tool_use id of the card hosting the iframe."),
    },
    async input => {
      const error = refusalFor(input.sessionId, "mcp_app_tool_call")
      if (error !== undefined) return json({ isError: true, content: [{ type: "text", text: error }] })
      return json(
        await service.callTool({
          sessionId: input.sessionId,
          server: input.server,
          tool: input.tool,
          originToolCallId: input.originToolCallId,
          ...(input.args ? { args: input.args } : {}),
          ...(callerSessionId ? { context: { callerSessionId } } : {}),
          ...(credentialSessionId ? { credentialSessionId } : {}),
        })
      )
    }
  )
}
