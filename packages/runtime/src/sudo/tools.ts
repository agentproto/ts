import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { sudoRequestSchema, sudoStatusSchema, type SudoResult } from "./contract.js"
import type { SudoService } from "./service.js"

function reply(result: SudoResult) {
  return {
    isError: !result.ok,
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: result,
  }
}

export function registerSudoTools(server: McpServer, service: SudoService, requester: string): void {
  server.registerTool("sudo_request", {
    description: "Register an exact machine-wide WinGet installation or upgrade request. Target local or a configured paired machine.",
    inputSchema: sudoRequestSchema,
  }, async args => reply(await service.call("request", args, requester)))

  server.registerTool("sudo_status", {
    description: "Read a sudo request by ID on the machine that received the request.",
    inputSchema: sudoStatusSchema,
  }, async args => reply(await service.call("status", args, requester)))
}
