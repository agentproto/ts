---
"@agentproto/command-sandbox": patch
"@agentproto/run": minor
"@agentproto/runtime": minor
---

A session of an app can no longer ask the daemon for what would act outside the app. The daemon judges each call from the session itself; sessions that belong to no app are unchanged.

- Refused: `config_set`; installing, updating or removing an app (`app_install`, `app_apply`, `app_resync`, `app_unapply`, `app_uninstall`, `app_data_purge`, `app_data_relocate`) or a harness; `mcp_import` and `skill_import`; what runs a command or starts an agent outside the app (`sandbox_exec`, `review_run`, `decision_run_review`, `decision_stage_escalate`, `policy_attach`, `policy_ack`, `llm_endpoint_start`, `inbound_watcher_start`, `terminal_start`, `terminal_input`, `created_tool_call`); `mcp_app_tool_call`; `session_migrate` and `session_continue_interrupted`; what opens the daemon to someone else (`remote_enable`, `tunnel_create`, `app_tunnel`, `pair_offer`, `pair_confirm`, `join_token_create`, `device_offer`, `app_link_mint`); `conversation_export` and `conversation_locate`; the `desktop_conversation_*` tools; the `*_driver` tools; and `maintain_run` (except for the maintenance app shipped with the daemon: a copy installed from another directory is refused too).
- `workflow_run_file` runs only the workflows the app declares in its manifest. A run started by a session of an app belongs to that app, and every tool that takes a `runId` (and `workflow_list`) only reaches that app's runs. A run of an app that is no longer installed cannot be retried.
- Cron jobs made by a session of an app cannot run a command, and the agents they start are held in the app's directories. They cannot start a workflow: such a job must be replaced by one that starts an agent. Such a session only sees, changes, fires or deletes its own app's jobs. This also applies to jobs that already exist. The app is recorded on the job, so it holds after the session's record is erased; a job made earlier by a session whose record is gone no longer runs and must be created again.
- `app_run` only runs the session's own app, and `app_status` and `app_stop` only reach that app's runs. `app_run`, `workflow_start` and `workflow_run_file` accept only a `cwd` the session can read, `workflow_start` only an `appRunId` of the app, and `workflow_publish` only a destination it can write.
- `agent_start`, called by the session or by one of its cron jobs, accepts only sessions of the app where it names one (`parentSessionId`, `succeeds`, `resumeSessionId`, `resumeFrom`, `attach`), by their id. An agent started by a cron job always has the app recorded on the job.
- The tools that run a conversation between agents (`conversation_open`, `conversation_run`, `conversation_turn`, `conversation_status`, `conversation_cancel`, `conversation_close`) only reach the ones sessions of the app started. One started before this version is reached by the user's own sessions only.
- `session_rename`, `session_set_pinned`, `session_unarchive`, `session_mark_completed`, `session_queue_promote`, `session_role_refresh`, `session_role_watch`, `session_artifact_add` and `session_artifact_pin` only change sessions of the app, named by their id.
- `fetch_page` reads public addresses only for these sessions, redirects included.
- The daemon's own directory is closed to these sessions wherever it is, also when it, or a directory in it, is a link to another disk. Only the programs and settings an agent needs to start are read there, and the session's own directories.
- A workflow run records the app of the session that started it (`RunLauncher.appBoundary`), so its tool steps stay judged for that app for as long as the run lives.

The page of an app still calls the tools its `ui.tools` lists.

The other session tools, `conversation_read` included, are not scoped by this change.

A workflow run started from a file belongs to the app that declares that file, also when two installed apps have a workflow of the same id: its agents are then held in that app's directories, and its default `cwd` is the app's.

An A2A task whose session ended without finishing a turn is now reported failed, not completed.

The address check of outgoing webhooks is stricter.
