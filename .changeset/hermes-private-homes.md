---
"@agentproto/harness": minor
"@agentproto/adapter-hermes": minor
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

Support Hermes Agent 1.x (0.13+ still works). Since 1.x one background gateway per `HERMES_HOME` runs every session with the env of the first client, so two sessions on `~/.hermes` could share a system prompt and an API key. Each hermes session now gets its own private `HERMES_HOME` (its adapter config dir), and its gateway stops with it, or 60 to 90 s later if agentproto died.

Logins, `SOUL.md`, memories, skills and installed plugins stay shared with `~/.hermes`. What changes: settings, cron jobs and plugins made from inside a session stay in that session, a session no longer connects to your messaging platforms, and `hermes sessions list` does not show it unless `HERMES_HOME` points at its home. The `lean` mode no longer passes `--ignore-user-config`, a measured no-op that 1.x refuses over ACP.

`session_restart` and a prompt after a daemon restart now bring back a hermes session's real conversation, not a summary. A session started before this version is not loaded natively any more: prompting or restarting it starts a fresh one with its transcript handed over, and `agent_start` with its id fails with a clear message. A restart that changes the system prompt now takes effect on 1.x, which otherwise keeps the first one.

`AgentCliStateHome` gains `isolate: "always"`, `shareReadOnly`, `disposable`, and the code-only hooks `prepare` and `release`.
