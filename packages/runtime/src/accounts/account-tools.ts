/**
 * Account-facing MCP tools registered together: live provider quota
 * (`quota_status`) and one-shot completion (`model_complete`).
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { registerModelCompleteTool } from "./model-complete-tool.js"
import { registerQuotaStatusTool, type QuotaStatusDeps } from "./quota-status-tool.js"

export function registerAccountTools(server: McpServer, quota: QuotaStatusDeps = {}): void {
  registerQuotaStatusTool(server, quota)
  registerModelCompleteTool(server)
}
