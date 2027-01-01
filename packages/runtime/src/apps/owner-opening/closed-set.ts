/**
 * Tool classifications for the owner opening. The first section applies to the screen-access path;
 * the registry owner's page-tool boundary follows it.
 *
 * The closed set states rule 8 and nothing more: spending, starting agents, installing, updating or removing apps, approvals, credentials and
 * accounts, devices and pairing, tunnels, host configuration, host files and terminals, and the reads of those. One explicit list with a reason
 * per entry. It wins for screen access: a tool in it is never open there, whatever the app's `ui.tools`, `exposes` or
 * `ui.remote.open` say. It is closed by NAME even for a tool of an app that bears the same name: a deliberate, stricter choice than the spec asks
 * for (the spec says the name decides nothing for an app tool), so the names of the host's own tools are not the apps' to reuse.
 *
 * One deliberate exception to "no sending, no permissions": `POST /apps/@agentproto/session-chat/open/telegram/session-link` trades the key of the
 * session app for the link-session token of one agent session, bound to that key (`service.ts`, `issueSessionLink`). It is not a tool call and
 * it opens nothing in this file: what the token may do is the app's `ui.toolScope`, exactly as for the link a chat message carries. See
 * `docs/reference/owner-opening-tools.md`, "One exception".
 *
 * Accounts stay out of this file's reach on purpose. The one place an account is connected from a phone has its own setting, `accounts.phoneConnect`
 * (`accounts/phone-connect/settings.ts`), its own proof-to-key chain (`accounts/phone-connect/access.ts`) and its own audit: an owner key of an app
 * never opens it, and opening it never opens an app. See `docs/reference/phone-connect-owner-access.md`.
 *
 * The open list is explicit: a host read is open only if it is in `OPEN_HOST_READS` (and the app lists it in its own `ui.tools`). A host tool
 * in neither list is closed too. Each open read was opened after reading the code that builds its output (see the table in the pull request):
 * no field carries a credential, a token, an env value, a signed or tokenised link, or a host file read by a path the caller chooses, and each
 * takes only the arguments of `OPEN_READ_ARGS`. Some open reads describe the whole host, not only the app (the lists of apps, sessions, tasks,
 * workflows, schedules and activities): rule 8 does not close them, and what the owner reads there is what the host's agents wrote or did.
 * The reads of one run or one session are the exception: they are open only for the route's own app (`own-app.ts`).
 *
 * A host read that rule 8 does not close and that is not open stays closed, in its own group, `NOT_OPENED_YET`: it is not "closed by rule 8",
 * it simply has not been opened. `closed-set.test.ts` freezes the open list and fails for a host read in none of the three lists.
 */

export interface ClosedEntry {
  readonly tool: string
  readonly reason: string
}

const group = (reason: string, tools: readonly string[]): ClosedEntry[] => tools.map(tool => ({ tool, reason }))

/** Host reads the owner's key may call, when the app lists them in its own `ui.tools`. None returns a secret or a signed link; several (the lists) describe the whole host, not only the app. */
export const OPEN_HOST_READS: readonly string[] = [
  // Lists, in their compact shape only (see `OPEN_READ_ARGS` and `project.ts`).
  "app_list",
  "app_catalog",
  "workflow_list",
  "routine_list",
  "cron_list",
  "task_list",
  "activities_list",
  "session_list",
  // Usage and pickers.
  "usage_rollup",
  "catalog_provider_models",
  "user_preset_list",
  // The reads of one run or one session of the route's own app (see `OWN_APP_READS`).
  "app_status",
  "workflow_status",
  "workflow_artifact_get",
  "agent_output",
  "app_session_events",
  "session_artifact_list",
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

/**
 * The arguments each open read accepts for this caller. Any other argument is refused (`host_only`, reason `host_read_args` in the audit line),
 * except `full`, which is dropped so the compact answer is served (`catalog_provider_models` takes it: a static catalogue, no host state).
 * Only what filters, sorts, pages or picks columns is allowed; never what widens to raw content, probes or calls out. `fields` only picks among
 * the compact columns (`hostReadArgs` sets `compact`), and the projection of `project.ts` runs after it.
 */
export const OPEN_READ_ARGS: Readonly<Record<string, readonly string[]>> = {
  // Lists. `fields` picks columns; `limit` and `cursor` page.
  app_list: ["limit", "cursor", "fields"],
  app_catalog: ["limit", "cursor", "fields"],
  workflow_list: ["limit", "cursor", "fields"],
  routine_list: ["limit", "cursor", "fields"],
  cron_list: ["limit", "cursor", "fields"],
  task_list: ["boardId", "status", "includeClosed", "view", "staleDays", "limit", "cursor", "fields"],
  activities_list: ["sessionId", "state", "kind", "source", "includeTerminal", "limit", "cursor", "fields"],
  // Not here, on purpose: includeCommands, includeExternal, includeCold, withMemory, stats, operatorDigests, compact (each widens or costs).
  session_list: ["kind", "onlyAlive", "status", "includeArchived", "collapseLineage", "ids", "q", "label", "cwd", "excludeLabelPrefix", "excludeLabels", "excludeKinds", "rootOnly", "parentSessionId", "updatedSince", "startedSince", "excludeNoise", "limit", "cursor", "fields"],
  catalog_provider_models: ["endpoint", "route", "limit", "cursor", "fields", "full"],
  user_preset_list: [],
  usage_rollup: ["window", "groupBy"],
  // The data plane of the app itself: the route's app id is forced; a path is the app's own (the tool refuses a traversal and a marker file).
  app_data_list: ["appId", "dir"],
  app_data_read: ["appId", "path"],
  app_state_get: ["appId", "tail"],
  app_state_list: ["appId", "stage", "item", "kinds", "since", "limit"],
  // Pickers: filters and pages over static or installed-adapter listings.
  adapter_list: ["adapter", "limit", "cursor", "fields"],
  harness_list: ["harness", "adapter", "limit", "cursor", "fields"],
  adapter_models: ["harness", "adapter", "limit", "cursor"],
  harness_models: ["harness", "adapter", "limit", "cursor"],
  catalog_models: ["harness", "adapter", "vendor", "route", "runnableOnly", "limit", "cursor", "fields"],
  harness_capabilities: ["harness", "adapter"],
  harness_preset_list: ["harnessSlug"],
  // The run or session of the route's OWN app only (`own-app.ts`): the id must belong to the app by the host's own record.
  app_status: ["appRunId", "full"],
  workflow_status: ["runId", "full"],
  workflow_artifact_get: ["runId", "key"],
  agent_output: ["sessionId", "lastN", "clean"],
  app_session_events: ["sessionId", "since", "limit"],
  session_artifact_list: ["sessionId"],
  // Status and help: `appPageCalls` adds counters only; `fresh` and `budgetMs` of host_load make the host sample again and are not allowed.
  daemon_health: ["appPageCalls"],
  host_load: ["detail"],
  tool_help: ["name", "topic"],
}

/** The open reads that take the page parameters, where `fields` must pick among the compact columns only. */
const COMPACT_WITH_FIELDS: ReadonlySet<string> = new Set(Object.entries(OPEN_READ_ARGS).filter(([, a]) => a.includes("fields")).map(([t]) => t))

/**
 * Why the arguments of an open read are not accepted, or undefined when they are. A call with an argument outside `OPEN_READ_ARGS[tool]` is
 * closed, not narrowed; `full` alone is ignored (see `hostReadArgs`).
 */
export function hostReadArgsProblem(tool: string, args: Record<string, unknown>): string | undefined {
  const allowed = OPEN_READ_ARGS[tool]
  if (allowed === undefined) return undefined
  for (const key of Object.keys(args)) if (key !== "full" && !allowed.includes(key)) return `argument "${key.slice(0, 40)}" is not allowed for ${tool}`
  switch (tool) {
    case "session_list":
      // Terminal, command and external rows are outside what an agent wrote or said; "all" is narrowed to agent sessions (see `hostReadArgs`).
      if (args.kind !== undefined && args.kind !== "agent-cli" && args.kind !== "all") return "only agent sessions are open"
      return undefined
    case "usage_rollup":
      // `byProfile` names the accounts: pass `groupBy` without `profile`.
      if (!Array.isArray(args.groupBy) || args.groupBy.includes("profile")) return "`groupBy` is needed and must not name `profile`"
      return undefined
    case "host_load":
      return args.detail !== undefined && args.detail !== "summary" ? "only the summary is open" : undefined
    default:
      return undefined
  }
}

/**
 * The arguments that run: `full` dropped (so a list answers in its compact shape, except where it is allowed), `fields` pinned to the compact
 * columns, and `session_list` narrowed to agent sessions whether the caller named a kind or not (the tool's own default includes terminals).
 */
export function hostReadArgs(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  if (OPEN_READ_ARGS[tool] === undefined) return args
  const { full, ...rest } = args
  const out: Record<string, unknown> = OPEN_READ_ARGS[tool]!.includes("full") && full !== undefined ? { ...rest, full } : rest
  if (COMPACT_WITH_FIELDS.has(tool) && out.fields !== undefined) out.compact = true
  if (tool === "session_list") out.kind = "agent-cli"
  return out
}

/** Host tools that take the app id of the route forced on them. */
export const OWNER_DATA_PLANE_TOOLS: readonly string[] = ["app_data_list", "app_data_read", "app_state_get", "app_state_list"]

export const CLOSED_HOST_TOOLS: readonly ClosedEntry[] = [
  ...group("accounts and credentials: a read of a credential list is the credential", [
    "account_health_clear", "account_health_list", "account_slots_list", "account_slots_prefer", "account_slots_swap",
    "auth_discover_credentials", "auth_profile_create", "auth_profile_delete", "auth_profile_import", "auth_profile_list",
    "auth_profile_refresh_models", "auth_profile_set_enabled", "auth_profile_set_models", "auth_profile_update",
    "telegram_bot_set_webhook", "telegram_bot_token_set", "telegram_bot_token_status", "join_token_create", "join_token_list", "join_token_revoke",
    "llm_endpoint_list_links", "llm_endpoint_set_upstream_link", "llm_endpoint_start", "llm_endpoint_status", "llm_endpoint_stop",
    "list_billing_providers", "setup_billing_provider", "quota_status", "sudo_request", "sudo_status",
  ]),
  ...group("devices and pairing: who may reach this host", [
    "device_add", "device_list", "device_offer", "device_pair_pending", "device_prompt", "device_rename", "device_revoke", "device_sessions",
    "pair_confirm", "pair_decline", "pair_list", "pair_offer", "pair_pending", "pair_revoke",
  ]),
  ...group("tunnels and remote access: addresses and switches of the host's own reach", [
    "app_tunnel", "list_tunnel_adapters", "remote_disable", "remote_enable", "remote_status", "setup_tunnel_provider",
    "tunnel_add_hostname", "tunnel_create", "tunnel_delete", "tunnel_list", "tunnel_login", "tunnel_remove_hostname", "tunnel_revoke", "tunnel_status", "tunnel_stop",
  ]),
  ...group("sites: packages published to a hosting service", [
    "list_site_adapters", "setup_site_provider", "site_publish", "site_status", "site_stop",
  ]),
  ...group("host configuration: settings, modes, bundles and providers of the host", [
    "config_get", "config_set", "tool_modes_get", "tool_modes_set", "bundle_create", "bundle_delete", "bundle_list", "bundle_update", "capability_discover",
    "harness_install", "adapter_install", "harness_preset_create", "harness_preset_delete", "harness_preset_set_default",
    "model_list_delete", "model_list_list", "model_list_resolve", "model_list_save", "user_preset_delete", "user_preset_resolve", "user_preset_save",
    "setup_eval_reporter", "setup_sandbox_provider", "setup_sentinel_provider", "setup_voice_provider", "role_list", "capabilities_catalog", "capabilities_inventory", "self_inspect",
    "inbound_endpoint_create", "inbound_endpoint_delete", "inbound_endpoint_list", "inbound_watcher_list", "inbound_watcher_start", "inbound_watcher_stop",
    "sentinel_list", "sentinel_routes", "sentinel_unwatch", "sentinel_watch", "sentinel_poll_now",
  ]),
  ...group("host files and directories", [
    "file_delete", "file_info", "file_read", "file_write", "directory_create", "directory_list", "app_external_list", "app_external_read",
    "fetch_page", "worktree_gc", "worktree_gc_status", "worktree_status", "branch_gc", "branch_gc_restore", "branch_gc_review_worktree", "branch_gc_status",
    "branch_gc_verdict", "branch_gc_verdict_get", "sandbox_checkpoint_gc", "sandbox_checkpoint_gc_status", "session_artifact_add",
    "session_artifact_pin",
  ]),
  ...group("terminals, commands and their output", [
    "terminal_input", "terminal_kill", "terminal_output", "terminal_sessions_list", "terminal_start", "command_execute", "command_list", "command_log_tail",
    "session_bg_task_tail", "sandbox_attach", "sandbox_egress_health", "sandbox_exec", "sandbox_gc", "sandbox_list",
    "browser_click", "browser_evaluate", "browser_extract_text", "browser_fill", "browser_get_dom", "browser_list_tabs", "browser_navigate",
    "browser_press_key", "browser_screencast_frame", "browser_screencast_start", "browser_screencast_stop", "browser_screenshot", "browser_scroll", "browser_select",
    "list_browsers", "page_render",
  ]),
  ...group("imported MCP servers: their lists and status, and what they can run", [
    "mcp_app_tool_call", "mcp_app_ui_index", "mcp_app_ui_read", "mcp_discovered_list", "mcp_import", "mcp_imported_call", "mcp_imported_list",
    "mcp_imported_remove", "mcp_imported_status", "mcp_imported_tool_list", "mcp_login_cancel", "mcp_login_complete", "mcp_login_start", "skill_import", "skill_imported_list", "skill_imported_remove", "skill_get", "skill_resync",
  ]),
  ...group("approvals and permissions: they keep their own page", [
    "approval_cancel", "approval_consume", "approval_get", "approval_request", "approval_routing_explain", "approval_rules_propose", "approval_wait",
    "permissions_explain", "permissions_list", "permissions_respond", "policy_ack", "policy_attach", "policy_cancel", "policy_list", "policy_status",
    "workflow_escalation_resolve", "run_request_input",
  ]),
  ...group("spending, starting an agent, installing, updating or removing: the owner's key adds no right to these", [
    "agent_export", "agent_interrupt", "agent_kill", "agent_prompt", "agent_set_effort", "agent_set_model", "agent_set_operator_label", "agent_set_posture",
    "agent_set_prompt_policy", "agent_start", "agentproto_session_chat", "app_apply", "app_call", "app_module_call", "app_install", "app_install_plan", "app_install_plan_apply",
    "app_link_mint", "app_provision", "app_resync", "app_run", "app_setup_run", "app_stop", "app_tool_call", "app_unapply", "app_uninstall", "app_updates",
    "app_data_migrate", "app_data_purge", "app_data_relocate", "app_data_write", "app_state_append",
    // Spend the owner's key on paid model calls and cancel host work already queued for it: rule 8, spending.
    "batch_cancel", "batch_submit",
    "create_agent", "create_driver", "create_tool", "created_tool_call", "delete_driver", "delete_tool", "load_driver", "update_driver",
    "conversation_cancel", "conversation_close", "conversation_export", "conversation_locate", "conversation_open", "conversation_run", "conversation_turn",
    "desktop_conversation_ask", "desktop_conversation_create", "cron_create", "cron_delete", "cron_run", "cron_update",
    "decision_decide", "decision_run_review", "jury_cancel", "jury_run", "maintain_run", "message_parent", "message_reply", "message_send", "model_complete",
    "pr_open", "reach_send", "review_cancel", "review_export", "review_pr", "review_run", "routine_reconcile", "routine_set_enabled", "routine_trigger",
    "transmit_message", "voice_transcribe", "workflow_cancel", "workflow_publish", "workflow_retry", "workflow_run_file", "workflow_start", "live_session",
    "followup_close", "followup_open", "followup_redate", "followup_test_channel", "task_claim", "task_create", "task_update",
  ]),
]

/**
 * Host reads no screen uses and rule 8 does not close: closed because nobody has read what they return yet, NOT because the spec closes them.
 * Moving one to `OPEN_HOST_READS` is the whole change, once its output has been read for a credential, a token, an env value, a tokenised link
 * or a host file chosen by the caller. They are refused for `ui.remote.open` as well (a host tool has no card).
 */
export const NOT_OPENED_YET: readonly ClosedEntry[] = group("not opened yet", [
  "agentproto_agents_overview", "app_artifact_get", "app_setup_status", "app_skill_get", "conversation_status", "desktop_conversation_list",
  "desktop_conversation_read", "inbox_list", "jury_status", "memory_list", "memory_read", "memory_recall", "memory_search", "review_status", "run_events",
  "session_artifact_get", "session_commands", "session_follows", "session_gc_status", "session_labels", "session_recap", "session_search", "session_stats",
  "session_transcript", "session_tree", "session_wrapup_status", "summarize_session", "tool_calls_list", "transcript_read", "transcript_search",
  "workspace_brain_status",
  // Takes no id and lists every session of the host: nothing ties it to the route's app.
  "app_session_tree",
  // Not opened yet: what they return has not been judged field by field.
  "app_modules", "conversation_read", "session_evidence", "session_usage", "session_context_status", "session_capabilities", "session_queue_list", "agent_sessions_list", "cron_get",
  // Read WORKFLOW.md definitions (frontmatter, steps, errors that may name a host path): nobody has judged their output for the owner's key yet.
  "workflow_definition_get", "workflow_definition_list",
  // Batch jobs: `profileRef` names the account that pays, `onComplete` carries a session to wake, `resultsPath` is a host path, and
  // `batch_results` hands back raw model output, the same material conversation_read and transcript_read keep closed. Not opened yet.
  "batch_list", "batch_results", "batch_status",
])

const CLOSED_BY_NAME: ReadonlyMap<string, string> = new Map(CLOSED_HOST_TOOLS.map(e => [e.tool, e.reason]))

/** Why this tool name is in the closed set (rule 8), or undefined when it is not. Exact names only: a host tool that is in no list is closed anyway (it is not an open host read). */
export function closedHostReason(tool: string): string | undefined {
  return CLOSED_BY_NAME.get(tool)
}


export type OwnerRefusalWhere = "approval-card" | "paired-browser" | "reopen"

interface OwnerPageClosedEntry extends ClosedEntry {
  readonly where: OwnerRefusalWhere
}

const pageGroup = (where: OwnerRefusalWhere, reason: string, tools: readonly string[]): OwnerPageClosedEntry[] =>
  group(reason, tools).map(entry => ({ ...entry, where }))

/** Known daemon tools the registry owner may reach through the normal page dispatcher.
 * Each still needs the applicable page declaration, tool gates and argument checks.
 */
export const OWNER_PAGE_SESSION_ARGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["agent_start", new Set("harness adapter presetId workspaceSlug cwd prompt label labelAddressing exclusiveLabel mode boardId taskId idempotencyKey dedupe permissionHold sentinel allowSharedCwd keepAlive skills bundles bundleValidation daemonMount model effort route inference access posture contextProfile wait maxCostUsd full fields origin worktree sandbox orchestrator".split(" "))],
  ["agent_prompt", new Set("sessionId id prompt interrupt queue steer deliverWithin deliverWithinVia dedupeKey".split(" "))],
  ["agent_kill", new Set("sessionId id reason outcome".split(" "))],
  ["agent_interrupt", new Set("sessionId id".split(" "))],
  ["agent_set_model", new Set("sessionId id model".split(" "))],
  ["agent_set_effort", new Set("sessionId id effort".split(" "))],
  ["agent_set_posture", new Set("sessionId id posture".split(" "))],
  ["session_restart", new Set("sessionId idOrName cols rows model effort access route posture contextProfile harness mode maxCostUsd preferNativeTerminal".split(" "))],
  ["session_archive", new Set("sessionId idOrName".split(" "))],
  ["session_unarchive", new Set("sessionId idOrName".split(" "))],
  ["session_rename", new Set("sessionId idOrName label title newSlug".split(" "))],
  ["session_set_pinned", new Set("sessionId idOrName pinned".split(" "))],
  ["session_reorder_pinned", new Set("ids".split(" "))],
  ["session_mark_completed", new Set("sessionId idOrName verdict summary note".split(" "))],
  ["session_continue_fresh", new Set("sessionId idOrName harness adapter model access notes askSource".split(" "))],
  ["session_compact", new Set("sessionId idOrName".split(" "))],
  ["session_queue_list", new Set("sessionId idOrName limit cursor fields full".split(" "))],
  ["session_queue_deliver", new Set("sessionId idOrName queueId queueIds".split(" "))],
  ["session_queue_drop", new Set("sessionId idOrName queueId".split(" "))],
  ["session_queue_promote", new Set("sessionId idOrName queueId".split(" "))],
])

export const OWNER_PAGE_HOST_TOOLS: ReadonlySet<string> = new Set([
  ...OWNER_PAGE_SESSION_ARGS.keys(),
  "user_preset_save", "user_preset_delete",
  "account_health_list", "account_slots_list", "activities_list", "adapter_list", "adapter_models", "agent_output",
  "agent_sessions_list", "agentproto_agents_overview", "agentproto_bureau_sessions", "agentproto_reviews",
  "agentproto_session_story", "agentproto_sessions", "agentproto_store", "agentproto_work_board", "app_artifact_get",
  "app_catalog", "app_data_list", "app_data_read", "app_data_write", "app_install", "app_install_plan",
  "app_install_plan_apply", "app_list", "app_list_applied", "app_modules", "app_resync", "app_run", "app_session_events",
  "app_session_tree", "app_setup_status", "app_skill_get", "app_state_append", "app_state_get", "app_state_list", "app_status",
  "app_stop", "app_tool_call", "app_uninstall", "app_updates", "auth_profile_list", "batch_list", "batch_results",
  "batch_status", "catalog_diff", "catalog_models", "catalog_provider_models", "conversation_read", "conversation_status",
  "cron_delete", "cron_get", "cron_list", "cron_run", "cron_runs", "daemon_health",
  "decision_collect_evidence", "decision_select_review", "decision_stage_classify", "decision_stage_escalate",
  "decision_stage_rules", "decision_validate_verdict", "desktop_conversation_list", "desktop_conversation_read", "device_list",
  "directory_list", "file_info", "file_read", "followup_get", "followup_list", "harness_capabilities", "harness_list",
  "harness_models", "harness_preset_list", "host_load", "inbox_ack", "inbox_list", "inbox_wait", "jury_status",
  "list_eval_reporters", "list_provider_presets", "list_sandbox_providers", "list_sentinel_adapters", "list_voice_providers",
  "mcp_app_ui_index", "mcp_app_ui_read", "mcp_discovered_list", "mcp_imported_call", "mcp_imported_list",
  "mcp_imported_status", "mcp_imported_tool_list", "memory_archive", "memory_dismiss", "memory_list", "memory_read",
  "memory_recall", "memory_search", "memory_supersede", "memory_write", "model_roles", "permissions_explain",
  "permissions_list", "policy_list", "policy_status", "quota_status", "review_ledger", "review_status", "routine_list",
  "routine_set_enabled", "routine_trigger", "run_events", "session_artifact_get", "session_artifact_list",
  "session_capabilities", "session_commands", "session_context_status", "session_events_poll", "session_evidence",
  "session_flag_status", "session_follows", "session_gc_status", "session_labels", "session_list",
  "session_recap", "session_search", "session_stats", "session_transcript", "session_tree", "session_usage",
  "session_wrapup_status", "sessions_report", "summarize_session", "task_claim", "task_create", "task_list",
  "task_steward_status", "task_update", "tool_calls_list", "tool_help", "tool_job_cancel", "tool_job_get", "tool_job_list",
  "transcript_read", "transcript_search", "usage_rollup", "user_preset_list", "user_preset_resolve", "workflow_artifact_get",
  "workflow_cancel", "workflow_definition_get", "workflow_definition_list", "workflow_list", "workflow_retry",
  "workflow_run_file", "workflow_status", "workspace_brain_ingest", "workspace_brain_query", "workspace_brain_status",
])

/** Page host tools that name an installed app in `appId`: another app than the route's needs the registry's yes on that app too (`app.tools.use`), at the call and again before it runs. */
export const OWNER_PAGE_APP_ID_TOOLS: ReadonlySet<string> = new Set([
  "app_artifact_get", "app_skill_get", "app_modules", "app_uninstall", "app_resync", "app_setup_status", "app_updates", "app_install", "app_install_plan",
])

/**
 * Tools that install or update an app. From the page they always ask a person on an approval card: the page's own confirm step is the only other check,
 * and an update can change the app's source or widen its rights without that being known before it is written. `app_uninstall` is not here.
 */
export const OWNER_PAGE_ALWAYS_ASK: ReadonlySet<string> = new Set(["app_install", "app_install_plan_apply", "app_resync"])

/**
 * The registry owner's tool boundary. Keep this explicit: new daemon tools
 * need a reviewed disposition before they can be reached through this door.
 */
const OWNER_PAGE_SPECIAL_REFUSALS: readonly OwnerPageClosedEntry[] = [
  ...pageGroup("approval-card", "Answers to approvals and permission requests belong to their own card.", [
    "approval_cancel", "approval_consume", "permissions_respond", "run_request_input", "workflow_escalation_resolve",
  ]),
  ...pageGroup("paired-browser", "The host manages approvals, policy and permission settings separately from app tool calls.", [
    "approval_get", "approval_request", "approval_routing_explain", "approval_rules_propose", "approval_wait", "policy_ack",
    "policy_attach", "policy_cancel",
  ]),
  ...pageGroup("paired-browser", "This tool handles session identity, lineage or a session-scoped capability.", [
    "agent_export",
    "agent_set_operator_label", "agent_set_prompt_policy", "session_adopt",
    "session_checkpoint", "session_command_self", "session_continue_interrupted",
    "session_follow", "session_gc", "session_handoff", "session_judge_jev", "session_migrate",
    "session_monitor",
    "session_role_refresh", "session_role_watch", "session_screencast_frame",
    "session_set_keepalive", "session_unfollow", "session_wrapup_apply",
    "session_wrapup_plan",
  ]),
  ...pageGroup("paired-browser", "This dispatcher cannot carry the owner's tool restrictions and approval recheck.", [
    "app_call", "app_module_call", "created_tool_call",
  ]),
  ...pageGroup("paired-browser", "This tool can attach to session lineage or install a job that runs arbitrary host actions.", [
    "cron_create", "cron_update", "routine_reconcile",
  ]),
  // The connected-tool guard must cover this entry before it can move to OWNER_PAGE_HOST_TOOLS.
  ...pageGroup("paired-browser", "The connected-tool host requires the same guard as other imported calls.", [
    "mcp_app_tool_call",
  ]),
  ...pageGroup("paired-browser", "The tool can run host commands without app confinement.", [
    "command_execute", "terminal_input", "terminal_start",
  ]),
]

const specialNames = new Set(OWNER_PAGE_SPECIAL_REFUSALS.map(entry => entry.tool))
const OWNER_PAGE_CLOSED_TOOLS: readonly OwnerPageClosedEntry[] = [
  ...OWNER_PAGE_SPECIAL_REFUSALS,
  ...CLOSED_HOST_TOOLS
    .filter(entry => !OWNER_PAGE_HOST_TOOLS.has(entry.tool) && !specialNames.has(entry.tool))
    .map(entry => ({ ...entry, where: "paired-browser" as const })),
]

const OWNER_PAGE_CLOSED_BY_NAME = new Map(OWNER_PAGE_CLOSED_TOOLS.map(entry => [entry.tool, entry]))

export function ownerPageClosedTool(tool: string): OwnerPageClosedEntry | undefined {
  return OWNER_PAGE_CLOSED_BY_NAME.get(tool)
}
