/**
 * AIP-53, owner opening, rule 8: the host's closed set, and the host reads that ARE open.
 *
 * The closed set is one explicit list with a reason per entry. It wins over everything: a tool in it is never open to the owner's key,
 * whatever the app's `ui.tools`, `exposes` or `ui.remote.open` say, and whatever its name is attached to (a tool of an app that bears one
 * of these names is closed as well: the names of the host's own tools are not the apps' to reuse).
 *
 * A host tool is open only if it is in `OPEN_HOST_READS` below. That list is frozen by a test, so a new host read never opens by
 * accident: someone has to put it here, by hand, after reading what it returns. A host read that is in neither list fails the partition
 * test of `closed-set.test.ts`.
 */

export interface ClosedEntry {
  readonly tool: string
  readonly reason: string
}

const group = (reason: string, tools: readonly string[]): ClosedEntry[] => tools.map(tool => ({ tool, reason }))

/** Host reads the owner's key may call, when the app lists them in its own `ui.tools`. Each one returns nothing secret, nothing about another app and no signed link. */
export const OPEN_HOST_READS: readonly string[] = [
  // The data plane of the app itself: the route's app id is forced on each (a value naming another app is refused).
  "app_data_list",
  "app_data_read",
  "app_state_get",
  "app_state_list",
  // Listings of harnesses, adapters and model catalogues: what a runner picker shows.
  "adapter_list",
  "adapter_models",
  "catalog_models",
  "harness_capabilities",
  "harness_list",
  "harness_models",
  "harness_preset_list",
  // Plain status of the host.
  "daemon_health",
  "host_load",
  "tool_help",
]

/** Host tools that take the app id of the route forced on them. */
export const OWNER_DATA_PLANE_TOOLS: readonly string[] = ["app_data_list", "app_data_read", "app_state_get", "app_state_list"]

export const CLOSED_HOST_TOOLS: readonly ClosedEntry[] = [
  ...group("accounts and credentials: a read of a credential list is the credential", [
    "account_health_clear", "account_health_list", "account_slots_list", "account_slots_prefer", "account_slots_swap",
    "auth_discover_credentials", "auth_profile_create", "auth_profile_delete", "auth_profile_import", "auth_profile_list",
    "auth_profile_refresh_models", "auth_profile_set_enabled", "auth_profile_set_models", "auth_profile_update",
    "telegram_bot_set_webhook", "telegram_bot_token_set", "telegram_bot_token_status", "join_token_create", "join_token_list", "join_token_revoke",
    "llm_endpoint_list_links", "llm_endpoint_set_upstream_link", "llm_endpoint_start", "llm_endpoint_status", "llm_endpoint_stop",
    "catalog_provider_models", "list_billing_providers", "setup_billing_provider", "quota_status", "sudo_request", "sudo_status",
  ]),
  ...group("devices and pairing: who may reach this host", [
    "device_add", "device_list", "device_offer", "device_pair_pending", "device_prompt", "device_rename", "device_revoke", "device_sessions",
    "pair_confirm", "pair_decline", "pair_list", "pair_offer", "pair_pending", "pair_revoke",
  ]),
  ...group("tunnels and remote access: addresses and switches of the host's own reach", [
    "app_tunnel", "list_tunnel_adapters", "remote_disable", "remote_enable", "remote_status", "setup_tunnel_provider",
    "tunnel_add_hostname", "tunnel_create", "tunnel_delete", "tunnel_list", "tunnel_login", "tunnel_remove_hostname", "tunnel_revoke", "tunnel_status", "tunnel_stop",
  ]),
  ...group("host configuration: settings, modes, bundles and providers of the host", [
    "config_get", "config_set", "tool_modes_get", "tool_modes_set", "bundle_create", "bundle_delete", "bundle_list", "bundle_update",
    "harness_install", "adapter_install", "harness_preset_create", "harness_preset_delete", "harness_preset_set_default",
    "model_list_delete", "model_list_list", "model_list_resolve", "model_list_save", "user_preset_delete", "user_preset_list", "user_preset_resolve", "user_preset_save",
    "setup_eval_reporter", "setup_sandbox_provider", "setup_sentinel_provider", "setup_voice_provider", "role_list", "capabilities_inventory", "self_inspect",
    "inbound_endpoint_create", "inbound_endpoint_delete", "inbound_endpoint_list", "inbound_watcher_list", "inbound_watcher_start", "inbound_watcher_stop",
    "sentinel_list", "sentinel_routes", "sentinel_unwatch", "sentinel_watch", "sentinel_poll_now",
  ]),
  ...group("host files and directories", [
    "file_delete", "file_info", "file_read", "file_write", "directory_create", "directory_list", "app_external_list", "app_external_read",
    "fetch_page", "worktree_gc", "worktree_gc_status", "worktree_status", "branch_gc", "branch_gc_restore", "branch_gc_review_worktree", "branch_gc_status",
    "branch_gc_verdict", "branch_gc_verdict_get", "sandbox_checkpoint_gc", "sandbox_checkpoint_gc_status", "session_artifact_add", "session_artifact_get",
    "session_artifact_list", "session_artifact_pin", "workflow_artifact_get", "app_artifact_get",
  ]),
  ...group("terminals, commands and their output", [
    "terminal_input", "terminal_kill", "terminal_output", "terminal_sessions_list", "terminal_start", "command_execute", "command_list", "command_log_tail",
    "session_bg_task_tail", "sandbox_attach", "sandbox_egress_health", "sandbox_exec", "sandbox_gc", "sandbox_list",
    "browser_click", "browser_evaluate", "browser_extract_text", "browser_fill", "browser_get_dom", "browser_list_tabs", "browser_navigate",
    "browser_press_key", "browser_screencast_frame", "browser_screencast_start", "browser_screencast_stop", "browser_screenshot", "browser_scroll", "browser_select",
    "list_browsers",
  ]),
  ...group("imported MCP servers: their lists and status, and what they can run", [
    "mcp_app_tool_call", "mcp_app_ui_index", "mcp_app_ui_read", "mcp_discovered_list", "mcp_import", "mcp_imported_call", "mcp_imported_list",
    "mcp_imported_remove", "mcp_imported_status", "mcp_imported_tool_list", "skill_import", "skill_imported_list", "skill_imported_remove", "skill_resync",
  ]),
  ...group("approvals and permissions: they keep their own page", [
    "approval_cancel", "approval_consume", "approval_get", "approval_request", "approval_routing_explain", "approval_rules_propose", "approval_wait",
    "permissions_explain", "permissions_list", "permissions_respond", "policy_ack", "policy_attach", "policy_cancel", "policy_list", "policy_status",
    "workflow_escalation_resolve", "run_request_input",
  ]),
  ...group("spending, starting an agent, installing, updating or removing: the owner's key adds no right to these", [
    "agent_export", "agent_interrupt", "agent_kill", "agent_prompt", "agent_set_effort", "agent_set_model", "agent_set_operator_label", "agent_set_posture",
    "agent_set_prompt_policy", "agent_start", "agentproto_session_chat", "app_apply", "app_call", "app_install", "app_install_plan", "app_install_plan_apply",
    "app_link_mint", "app_provision", "app_resync", "app_run", "app_setup_run", "app_stop", "app_tool_call", "app_unapply", "app_uninstall", "app_updates",
    "app_data_migrate", "app_data_purge", "app_data_relocate", "app_data_write", "app_state_append",
    "create_agent", "create_driver", "create_tool", "created_tool_call", "delete_driver", "delete_tool", "load_driver", "update_driver",
    "conversation_cancel", "conversation_close", "conversation_export", "conversation_locate", "conversation_open", "conversation_run", "conversation_turn",
    "desktop_conversation_ask", "desktop_conversation_create", "cron_create", "cron_delete", "cron_run", "cron_update",
    "decision_decide", "decision_run_review", "jury_cancel", "jury_run", "maintain_run", "message_parent", "message_reply", "message_send", "model_complete",
    "pr_open", "reach_send", "review_cancel", "review_export", "review_pr", "review_run", "routine_reconcile", "routine_set_enabled", "routine_trigger",
    "transmit_message", "voice_transcribe", "workflow_cancel", "workflow_publish", "workflow_retry", "workflow_run_file", "workflow_start", "live_session",
    "followup_close", "followup_open", "followup_redate", "followup_test_channel", "task_claim", "task_create", "task_update",
  ]),
  ...group("sessions and their content: what was typed, run or answered may hold secrets and signed links", [
    "agent_output", "agent_sessions_list", "app_session_events", "app_session_tree", "conversation_read", "conversation_status", "desktop_conversation_list",
    "desktop_conversation_read", "inbox_ack", "inbox_list", "inbox_wait", "run_events", "session_adopt", "session_archive", "session_capabilities", "session_checkpoint",
    "session_command_self", "session_commands", "session_compact", "session_context_status", "session_continue_fresh", "session_continue_interrupted",
    "session_events_poll", "session_evidence", "session_flag_status", "session_follow", "session_follows", "session_gc", "session_gc_status", "session_handoff",
    "session_judge_jev", "session_labels", "session_list", "session_mark_completed", "session_migrate", "session_monitor", "session_queue_deliver", "session_queue_drop",
    "session_queue_list", "session_queue_promote", "session_recap", "session_rename", "session_reorder_pinned", "session_restart", "session_role_refresh",
    "session_role_watch", "session_screencast_frame", "session_search", "session_set_keepalive", "session_set_pinned", "session_stats", "session_transcript",
    "session_tree", "session_unarchive", "session_unfollow", "session_usage", "session_wrapup_apply", "session_wrapup_plan", "session_wrapup_status",
    "sessions_report", "summarize_session", "tool_calls_list", "tool_job_cancel", "tool_job_get", "tool_job_list", "transcript_read", "transcript_search",
    "agentproto_bureau_sessions", "agentproto_sessions", "agentproto_session_story", "agentproto_terminal",
  ]),
  ...group("memory and the workspace brain: notes written for the host's agents", [
    "memory_archive", "memory_dismiss", "memory_list", "memory_read", "memory_recall", "memory_search", "memory_supersede", "memory_write",
    "workspace_brain_ingest", "workspace_brain_query", "workspace_brain_status",
  ]),
  ...group("other apps: a page reads its own app only", [
    "app_catalog", "app_list", "app_list_applied", "app_setup_status", "app_skill_get", "app_status", "agentproto_agents_overview", "agentproto_reviews",
    "agentproto_store", "agentproto_work_board",
  ]),
  ...group("automation, schedules and run state of the host", [
    "activities_list", "cron_get", "cron_list", "routine_list", "workflow_list", "workflow_status", "task_list", "task_steward_status", "followup_get", "followup_list",
    "review_ledger", "review_status", "jury_status", "decision_collect_evidence", "decision_select_review", "decision_stage_classify", "decision_stage_escalate",
    "decision_stage_rules", "decision_validate_verdict", "catalog_diff",
  ]),
  ...group("spend and usage of the host", ["usage_rollup", "list_provider_presets", "list_eval_reporters", "list_sandbox_providers", "list_sentinel_adapters", "list_voice_providers"]),
]

const CLOSED_BY_NAME: ReadonlyMap<string, string> = new Map(CLOSED_HOST_TOOLS.map(e => [e.tool, e.reason]))

/** Why this tool name is in the closed set, or undefined when it is not. Exact names only: a host tool that is in no list is closed anyway (it is not an open host read). */
export function closedHostReason(tool: string): string | undefined {
  return CLOSED_BY_NAME.get(tool)
}
