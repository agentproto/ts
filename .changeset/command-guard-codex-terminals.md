---
"@agentproto/harness": minor
"@agentproto/runtime": minor
"@agentproto/sdk": patch
---

The command guard now covers the commands of Codex sessions and the terminals the daemon opens.

Codex runs each command in a login shell, which put the real tools back ahead of the guard's PATH shims. A guarded Codex session now also gets the daemon's PATH through `shell_environment_policy.set.PATH` in its `CODEX_CONFIG`; the user's Codex config file is only read, its other variables still apply, and a `PATH` it sets stays behind the shims. Codex sessions follow the host's configured guard mode, like other agents.

Terminals (`terminal_start`, the terminal panel, a restart into a terminal) get the installed shims first on PATH, with the caller `terminal` in the journal and in `observe` mode unless their caller or the daemon's env sets `AGENTPROTO_COMMAND_GUARD`: they are journaled, never blocked.

`@agentproto/sdk` now declares `smol-toml`, which the bundled harness imports.
