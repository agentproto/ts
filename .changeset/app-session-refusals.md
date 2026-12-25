---
"@agentproto/runtime": minor
---

A session of an app can no longer ask the daemon for what would act outside the app. The daemon judges each call from the session itself; sessions that belong to no app are unchanged.

- Refused: `config_set`, `app_install`, `mcp_import`, `sandbox_exec`, the `desktop_conversation_*` tools, and `maintain_run` (except for the maintenance app shipped with the daemon).
- `workflow_run_file` runs only the workflows the app declares in its manifest. A run started by a session of an app belongs to that app, and `workflow_retry` only reaches that app's runs.
- Cron jobs made by a session of an app cannot run a command, and the agents they start are held in the app's directories. Such a session only changes, fires or deletes its own app's jobs. This also applies to jobs that already exist.
- `app_run`, `workflow_start` and `workflow_run_file` accept only a `cwd` the session can read.
- `fetch_page` reads public addresses only for these sessions, redirects included.
- `command_execute` keeps the daemon's directory closed to these sessions when that directory is a link to another disk.

Reading other sessions is not covered by this change.

The address check of outgoing webhooks now also recognizes an IPv4 address written as an IPv6 one in hexadecimal.
