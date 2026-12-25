---
"@agentproto/runtime": minor
---

A session of an app can no longer ask the daemon for what would act outside the app. The daemon judges each call from the session itself; sessions that belong to no app are unchanged.

- Refused: `config_set`, `app_install`, `mcp_import`, `sandbox_exec`, the `desktop_conversation_*` tools, and `maintain_run` (except for the maintenance app shipped with the daemon: a copy installed from another directory is refused too).
- `workflow_run_file` runs only the workflows the app declares in its manifest. A run started by a session of an app belongs to that app, and every tool that takes a `runId` (and `workflow_list`) only reaches that app's runs. A run of an app that is no longer installed cannot be retried.
- Cron jobs made by a session of an app cannot run a command, and the agents they start are held in the app's directories. They cannot start a workflow: such a job must be replaced by one that starts an agent. Such a session only sees, changes, fires or deletes its own app's jobs. This also applies to jobs that already exist. The app is recorded on the job, so it holds after the session's record is erased; a job made earlier by a session whose record is gone no longer runs and must be created again.
- `app_run` only runs the session's own app. `app_run`, `workflow_start` and `workflow_run_file` accept only a `cwd` the session can read, and `workflow_publish` only a destination it can write.
- `fetch_page` reads public addresses only for these sessions, redirects included.
- `command_execute` keeps the daemon's directory closed to these sessions when that directory is a link to another disk. So do their agents when `AGENTPROTO_HOME` is outside the user's home.

Reading other sessions is not covered by this change.

An A2A task whose session ended without finishing a turn is now reported failed, not completed.

The address check of outgoing webhooks now also recognizes an IPv4 address written as an IPv6 one in hexadecimal.
