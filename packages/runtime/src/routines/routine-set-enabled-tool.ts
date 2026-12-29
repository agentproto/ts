/** The `routine_set_enabled` tool: switches an installed app's routine, or an agent card's routine, on or off. */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { RoutineRegistrar } from "../automation/routine-registrar.js"
import { RoutineError } from "./routine-error.js"
import { ROUTINE_SET_ENABLED_DESCRIPTION, routineSetEnabledSchema } from "./routine-list.js"

// An app's own routines register disabled; this is how a person turns one on or off.
// It installs or removes a host cron job, so like `routine_reconcile` it stays out of
// DEFAULT_ORCHESTRATOR_TOOLS, and it is a reserved act (`host_exec_and_auth`, like `cron_create`).
export function registerRoutineSetEnabled(server: McpServer, routineRegistrar: RoutineRegistrar): void {
  server.registerTool(
    "routine_set_enabled",
    { description: ROUTINE_SET_ENABLED_DESCRIPTION, inputSchema: routineSetEnabledSchema },
    async input => {
      try {
        const result = await routineRegistrar.setAppRoutineEnabled(input.ref, input.enabled, input.fingerprint !== undefined ? { fingerprint: input.fingerprint } : undefined)
        return { content: [{ type: "text" as const, text: JSON.stringify({ ref: input.ref, enabled: input.enabled, ...result }) }] }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const error = err instanceof RoutineError ? { error: err.code, message } : { error: message }
        return {
          content: [{ type: "text" as const, text: JSON.stringify(error) }],
          isError: true,
        }
      }
    },
  )
}
