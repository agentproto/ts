/**
 * What was decided, for the session of an app, about each tool that works on sessions, their conversations and their transcripts.
 * A tool of these families needs a line here: `app-session-refusals-gateway.test.ts` compares the list with what the daemon mounts.
 *
 *   refused      no session of an app may call it (`NEVER` in `refusal.ts` says why)
 *   own-session  only on sessions of the same app, named by their id; no session named = the caller itself
 *   own-app      the tool only reaches what the sessions of the same app started
 *   drive        the check on driving another session decides (`checkDrive`); `session_restart` may only give a posture that restricts
 *   self         works on the calling session only
 *   not-scoped   not scoped by this change
 */

export type SessionToolChoice = "refused" | "own-session" | "own-app" | "drive" | "self" | "not-scoped"

const each = <C extends SessionToolChoice>(choice: C, tools: readonly string[]): Record<string, C> => Object.fromEntries(tools.map(tool => [tool, choice]))

export const SESSION_TOOL_FAMILIES = /^(conversation|transcript|sessions?)_/

export const SESSION_TOOL_CHOICES: Readonly<Record<string, SessionToolChoice>> = {
  ...each("refused", ["conversation_export", "conversation_locate", "session_continue_interrupted", "session_migrate"]),
  ...each("own-session", [
    "session_artifact_add", "session_artifact_pin", "session_mark_completed", "session_queue_promote", "session_rename", "session_role_refresh",
    "session_role_watch", "session_set_pinned", "session_unarchive",
  ]),
  ...each("own-app", ["conversation_cancel", "conversation_close", "conversation_open", "conversation_run", "conversation_status", "conversation_turn"]),
  ...each("drive", ["session_continue_fresh", "session_handoff", "session_restart"]),
  ...each("self", ["session_command_self"]),
  ...each("not-scoped", [
    "conversation_read", "session_adopt", "session_archive", "session_artifact_get", "session_artifact_list", "session_bg_task_tail", "session_capabilities",
    "session_checkpoint", "session_commands", "session_compact", "session_context_status", "session_events_poll", "session_evidence", "session_flag_status",
    "session_follow", "session_follows", "session_gc", "session_gc_status", "session_judge_jev", "session_labels", "session_list", "session_monitor",
    "session_queue_deliver", "session_queue_drop", "session_queue_list", "session_recap", "session_reorder_pinned", "session_screencast_frame", "session_search",
    "session_set_keepalive", "session_stats", "session_transcript", "session_tree", "session_unfollow", "session_usage", "session_wrapup_apply",
    "session_wrapup_plan", "session_wrapup_status", "sessions_report", "transcript_read", "transcript_search",
  ]),
}
