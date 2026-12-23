/**
 * The daemon's own tools that only read, announced as such to MCP clients with
 * the annotation `readOnlyHint: true`.
 *
 * A read-only harness session refuses any MCP tool that is not announced as a
 * read, so without this it cannot call even a plain state read such as
 * `session_tree`. The list below is
 * the ONE place that says which tools carry the hint; the registration proxy
 * reads it, so a tool is never annotated by hand at its registration.
 *
 * A tool is here only when its handler was read and it
 *   - writes no state and starts or stops nothing,
 *   - sends nothing outside the machine (no URL, no query to an outside
 *     service, no model call, no account or cache refresh),
 *   - acknowledges or consumes nothing,
 *   - returns no secret and no data reserved to the operator.
 *   - returns NO CONTENT of another session, run or store: names, ids, states,
 *     counts and dates only. A conversation, a prompt or message body, a full
 *     command line, a command output, a memory, an artifact or a report is
 *     content. A tool with a `full` mode (or any field) that can return such
 *     text is out as a whole, because the annotation is per tool, not per call.
 * Why: a read-only session may be an agent with few grants that also has a
 * web tool. With the hint on a content read it could read every other
 * session's conversation, logs or memory and send them out; today the
 * read-only refusal stops that. Content reads need a rule written for the
 * agent instead.
 * When in doubt a tool stays out. Left out for that reason: `transcript_read`,
 * `transcript_search`, `session_search`, `session_recap`, `command_log_tail`,
 * `memory_read`, `memory_list`, `run_events`, `workflow_artifact_get`,
 * `session_artifact_list`, `session_commands`, `session_queue_list` (prompt
 * text), `conversation_status`, `jury_status`, `review_status` (full report),
 * `cron_get`, `cron_list` (the action), `command_list`, `agent_sessions_list`,
 * `terminal_sessions_list`, `session_list` (their rows carry prompt previews,
 * commands and errors, and `full` carries command output), `task_list`, `workflow_status`, `workflow_list`,
 * `policy_status`, `policy_list` (gate output, verdicts), `routine_list`.
 * Also left out although it looks like a read:
 * `fetch_page`, `web_search`, `inbox_list` and `inbox_ack` (a mailbox),
 * `summarize_session` (calls a model), `usage_rollup`, `config_get`,
 * `approval_get`, `permissions_list` (they can carry secrets or request
 * contents), `device_list`, `pair_list`, `join_token_list`, `tunnel_*`,
 * `remote_status` (operator-reserved), `app_data_*`, `app_state_*`,
 * `app_external_*` (app data under its own read grants), `app_catalog`,
 * `catalog_*`, `adapter_*`, `harness_*` (reach outside or probe), `model_list_list`
 * (seeds a missing file), `memory_search` (may call a search backend),
 * `terminal_output`, `agent_output`, `session_bg_task_tail` (raw output, a device
 * mirror), `tool_calls_list` (probes processes), `worktree_*`, `branch_gc_*`,
 * `sandbox_*`, `session_gc_status`, `session_evidence` (ask the forge), `host_load`,
 * `daemon_health`, `llm_endpoint_status`, `mcp_*` (connect upstream or hold env).
 *
 * The hint set here reaches the client listing (`tools/list`, `tool_search`),
 * which is what the harness's read-only mode reads. It does NOT reach the
 * action gate: `withToolDenyGate` captures the registration's own hint before
 * this proxy adds one, so the gate's `read-only-hint` rule never sees it. That
 * is harmless today because every name here is also a declared no-effect
 * action (`READ_ONLY_NATIVE_TOOLS`), which the gate reads on its own; do not
 * rely on this annotation to classify a call in the gate. The test keeps both
 * lists, the action declarations and the tool docs in step.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

export const READ_ONLY_HINT_TOOLS: readonly string[] = [
  "permissions_explain",
  "role_list",
  "session_context_status",
  "session_follows",
  "session_tree",
  "session_usage",
  "skill_imported_list",
  "tool_help",
]

const HINTED = new Set(READ_ONLY_HINT_TOOLS)

type Registered = { annotations?: { readOnlyHint?: boolean }; update?: (updates: { annotations: Record<string, unknown> }) => unknown } | undefined

/**
 * Announce the listed tools as reads when they are registered. A registration
 * that sets `readOnlyHint` itself is left as it is; nothing else changes.
 */
export function withReadOnlyHints(server: McpServer): McpServer {
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "tool" || prop === "registerTool") {
        return (name: string, ...rest: unknown[]): unknown => {
          const registered: Registered = Reflect.apply(Reflect.get(target, prop, target), target, [name, ...rest])
          if (HINTED.has(name) && registered?.update && registered.annotations?.readOnlyHint === undefined) {
            registered.update({ annotations: { ...registered.annotations, readOnlyHint: true } })
          }
          return registered
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}
