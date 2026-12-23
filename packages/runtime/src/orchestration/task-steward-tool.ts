/**
 * MCP tool `task_steward_status`: the steward's mode, last digest, per-rule
 * counters and the tail of its journal. Read-only, operator-scoped (the
 * journal spans every board).
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import { taskStewardOf } from "./task-steward.js"

export function registerTaskStewardStatusTool(
  server: Pick<McpServer, "tool">,
  opts: { ledger?: object; isOperator: () => boolean },
): void {
  const reply = (payload: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(payload) }] })
  server.tool(
    "task_steward_status",
    "Task steward status: mode, last digest, counters per rule, last journal lines. Operator only.",
    { limit: z.number().int().min(0).max(100).optional().describe("Journal lines, default 20.") },
    async input => {
      if (!opts.isOperator()) return reply({ error: "operator only" })
      const steward = taskStewardOf(opts.ledger)
      if (!steward) return reply({ error: "task steward not running" })
      return reply(await steward.status(input.limit))
    },
  )
}
