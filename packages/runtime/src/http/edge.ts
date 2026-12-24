/**
 * What is answered at the edge of the daemon, before CORS, `validateHost` and every allowlist: a request addressed to (or carrying the origin of) an
 * MCP App sandbox. Moved out of `http-server.ts` unchanged, so that what else is answered on an origin of its own has one place to be read.
 */

import type { IncomingMessage, ServerResponse } from "node:http"

import type { McpAppSandbox } from "../sandbox/mcp-app.js"

/**
 * MCP App sandbox origin (R1/R2): a request addressed to a sandbox host is served by the sandbox handler alone (document-only, no CORS) and never
 * reaches a daemon route; a request to the daemon that CARRIES a sandbox origin (Origin/Referer) is refused, so no allowlist entry can re-admit it.
 * True when the request was answered here.
 */
export function serveEdge(req: IncomingMessage, res: ServerResponse, mcpSandbox: McpAppSandbox): boolean {
  const sandboxKind = mcpSandbox.classifyHost(req.headers.host)
  if (sandboxKind) {
    mcpSandbox.handle(req, res, sandboxKind)
    return true
  }
  if (mcpSandbox.isSandboxRequest(req)) {
    res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" })
    res.end(JSON.stringify({ error: "forbidden_sandbox_origin", message: "MCP App sandbox origins are never trusted by the daemon." }))
    return true
  }
  return false
}

/** R1/R2 for WebSocket: a sandbox host or a sandbox Origin never upgrades. */
export function edgeRefusesUpgrade(req: IncomingMessage, mcpSandbox: McpAppSandbox): boolean {
  return Boolean(mcpSandbox.classifyHost(req.headers.host)) || mcpSandbox.isSandboxRequest(req)
}
