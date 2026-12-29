import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import type { IncomingMessage } from "node:http"

import { isToolRegistered } from "../tools/guarded-call/in-process-tools.js"
import type { RequestTiming } from "./request-timing.js"

export function noteMcpRequest(req: IncomingMessage, server: McpServer, timing: RequestTiming, message: unknown): void {
  timing.noteParsedBody(req, message, name => isToolRegistered(server, name) === true)
}

export function observeMcpRequest(
  transport: StreamableHTTPServerTransport,
  req: IncomingMessage,
  server: McpServer,
  timing: RequestTiming,
  onMessage: () => void,
): void {
  const dispatch = transport.onmessage
  transport.onmessage = (message, extra) => {
    onMessage()
    noteMcpRequest(req, server, timing, message)
    dispatch?.(message, extra)
  }
}
