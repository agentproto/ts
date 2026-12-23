---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Command guard: cover app UI builds, `command_execute` and Claude Desktop sessions.

- An app's `ui.build` runs behind the installed guard shims (caller `ui-build`), waits at most 60 s and has 180 s in total instead of 120. A build refused as busy (exit 75) is no longer a build failure: the previous bundle is served and the next request tries again; `app pack --release` refuses to ship that stale bundle. A build that times out is stopped with everything it started.
- `command_execute` and cron `command` jobs run behind the guard (caller `command-execute`) and wait at most half their timeout.
- New `agentproto hook command-guard`, a Claude Code SessionStart hook that puts the shims on the PATH of a Claude Desktop session, in observe mode by default. Opt-in: `agentproto hook install --host claude-desktop --command-guard observe|configured|off`.
- A daemon started from a Claude Desktop shell drops the guard variables it inherited from it.
- The journal keeps the reason of `AGENTPROTO_COMMAND_GUARD_ALLOW` for every accepted command, also when the decision is `allow`.
- New lean subpath `@agentproto/runtime/command-guard-env`.
