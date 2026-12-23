/**
 * MCP tool `model_complete`: one bounded model call through the daemon, no
 * agent session. See `model-complete.ts` for the contract.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { completeModel, modelCompleteInputSchema, type ModelCompleteDeps } from "./model-complete.js"

export function registerModelCompleteTool(server: McpServer, deps: ModelCompleteDeps = {}): void {
  server.tool(
    "model_complete",
    "One-shot text completion through the daemon: no session, no harness, no tools. " +
      "Pass `profileRef` (an API-key auth profile id or `slot:<name>`), `model`, and `prompt` " +
      "(+ optional `system`) or `messages`. Returns `{text, model, profileRef, usage, ms}`, or an " +
      "error `{error, message}` (`unsupported_for_oneshot` for subscription profiles: use a session).",
    modelCompleteInputSchema.shape,
    async (input) => {
      const result = await completeModel(input, deps)
      if (result.ok) return { content: [{ type: "text" as const, text: JSON.stringify(result) }] }
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ error: result.error, message: result.message, ...(result.retryAfter ? { retryAfter: result.retryAfter } : {}), ms: result.ms }) }],
        isError: true as const,
      }
    },
  )
}
