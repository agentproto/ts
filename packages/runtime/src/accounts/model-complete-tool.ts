/**
 * MCP tool `model_complete`: one bounded model call through the daemon, no
 * agent session. See `model-complete.ts` for the contract.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { completeModel, type ModelCompleteDeps } from "./model-complete.js"

export function registerModelCompleteTool(server: McpServer, deps: ModelCompleteDeps = {}): void {
  server.tool(
    "model_complete",
    "One-shot text completion through the daemon: no session, no harness, no tools. " +
      "Pass `profileRef` (an API-key auth profile id or `slot:<name>`), `model`, and `prompt` " +
      "(+ optional `system`) or `messages`. Returns `{text, model, profileRef, usage, ms}`, or an " +
      "error `{error, message}` (`unsupported_for_oneshot` for subscription profiles: use a session).",
    {
      profileRef: z.string().min(1).describe("Auth-profile id, or `slot:<name>`."),
      model: z.string().min(1).describe("Model id allowed by the profile."),
      prompt: z.string().optional().describe("User prompt. Ignored when `messages` is given."),
      system: z.string().optional().describe("Optional system prompt (with `prompt`)."),
      messages: z
        .array(z.object({ role: z.enum(["system", "user", "assistant"]), content: z.string() }))
        .optional()
        .describe("Full message list instead of `prompt`."),
      maxTokens: z.number().int().positive().optional().describe("Output token cap (default 256)."),
      temperature: z.number().min(0).max(2).optional(),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Hard deadline for the whole call in ms (default 15000, max 120000)."),
    },
    async (input) => {
      const result = await completeModel(input, deps)
      if (result.ok) return { content: [{ type: "text" as const, text: JSON.stringify(result) }] }
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ error: result.error, message: result.message, ms: result.ms }) }],
        isError: true as const,
      }
    },
  )
}
