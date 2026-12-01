/**
 * Daemon tools that have no family doc yet. This list may only shrink: never
 * add a name (CI refuses it, see scripts/check-tool-docs-legacy.mjs). To
 * document a tool, add it to a family doc and delete its line here.
 *
 * Format read by the CI guard: one quoted name per line, sorted.
 */
import type { DaemonToolName } from "../daemon-tool-names.generated.js"

export const LEGACY_UNDOCUMENTED_TOOLS: readonly DaemonToolName[] = [
  "activities_list",
  "agentproto_agents_overview",
  "agentproto_bureau_sessions",
  "agentproto_reviews",
  "agentproto_session_chat",
  "agentproto_session_story",
  "agentproto_sessions",
  "agentproto_store",
  "agentproto_work_board",
  "browser_click",
  "browser_evaluate",
  "browser_extract_text",
  "browser_fill",
  "browser_get_dom",
  "browser_list_tabs",
  "browser_navigate",
  "browser_press_key",
  "browser_screencast_frame",
  "browser_screencast_start",
  "browser_screencast_stop",
  "browser_screenshot",
  "browser_scroll",
  "capabilities_inventory",
  "daemon_health",
  "directory_create",
  "directory_list",
  "fetch_page",
  "file_delete",
  "file_info",
  "file_read",
  "file_write",
  "host_load",
  "live_session",
  "role_list",
  "self_inspect",
  "tool_calls_list",
  "tool_help",
  "usage_rollup",
]
