/**
 * MCP tools `mcp_login_start`, `mcp_login_complete` and `mcp_login_cancel`:
 * connect an imported OAuth MCP server without a terminal. See
 * `login-session.ts` for the contract.
 */

import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { McpLoginError, mcpLoginSessions, type McpLoginProxy, type McpLoginSessions } from "./login-session.js"

export interface McpLoginToolDeps {
  proxy?: McpLoginProxy | undefined
  sessions?: () => McpLoginSessions
}

function ok(body: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(body) }] }
}

function fail(error: unknown) {
  const body =
    error instanceof McpLoginError
      ? { error: error.code, message: error.message, ...(error.loginId ? { loginId: error.loginId } : {}) }
      : { error: "login_failed", message: "the connection could not be handled" }
  return { content: [{ type: "text" as const, text: JSON.stringify(body) }], isError: true as const }
}

export function registerMcpLoginTools(server: McpServer, deps: McpLoginToolDeps = {}): void {
  const sessions = (): McpLoginSessions => (deps.sessions ?? mcpLoginSessions)()
  server.tool(
    "mcp_login_start",
    "Start connecting an imported MCP server that signs in with OAuth, with no terminal. " +
      "Returns `{loginId, authorizationUrl, instruction, expiresAt}`: give the person the link and " +
      "ask them to approve; a person must do that, never you. Then call `mcp_login_complete`. " +
      "The server must already be imported (`mcp_import`). One connection per import at a time; it expires by itself.",
    {
      alias: z.string().min(1).describe("Alias (or id) of the imported MCP, from `mcp_imported_status`."),
      scope: z.string().max(1000).optional().describe("OAuth scope to request; default: the import's own or the server's."),
    },
    async input => {
      try {
        return ok(await sessions().start(input, { ...(deps.proxy ? { proxy: deps.proxy } : {}) }))
      } catch (error) {
        return fail(error)
      }
    }
  )
  server.tool(
    "mcp_login_complete",
    "Finish a connection started with `mcp_login_start`. Waits for the person's approval to reach this machine " +
      "(`waitMs`, default 20 s, at most 120 s) and returns `{status}`: `pending` (call again), `connected` (with `tools`), " +
      "`denied`, `failed`, `expired` or `cancelled`. If the person's browser is on another device, pass the whole address " +
      "it ended on (it starts with http://127.0.0.1 and will not load) as `callbackUrl`; it works once.",
    {
      loginId: z.string().min(1),
      callbackUrl: z.string().max(8192).optional().describe("The address the browser ended on, when the redirect could not reach this machine."),
      waitMs: z.number().int().min(0).max(120_000).optional(),
    },
    async input => {
      try {
        return ok(await sessions().complete(input))
      } catch (error) {
        return fail(error)
      }
    }
  )
  server.tool(
    "mcp_login_cancel",
    "Cancel a connection that is waiting for the person: its link stops working. Safe to call on a finished one.",
    { loginId: z.string().min(1) },
    async input => {
      try {
        return ok(await sessions().cancel(input.loginId))
      } catch (error) {
        return fail(error)
      }
    }
  )
}
