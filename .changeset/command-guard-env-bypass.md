---
"@agentproto/runtime": patch
---

Harden the command guard against session-supplied environment overrides.

Security: the command guard shim no longer reads its mode or home directory from the command's environment. A session or child process could previously set `AGENTPROTO_COMMAND_GUARD=off` (or redirect `AGENTPROTO_COMMAND_GUARD_HOME` to a forged config) to disable the guard and run heavy commands without admission. The shim now reads mode and home from the daemon's baked home only, so session-controlled environment variables cannot disable the guard by overriding them.

The `AGENTPROTO_COMMAND_GUARD_ALLOW` environment variable was already ignored by the shim. Operator unblocking continues to work through `agentproto host guard-exception`, which writes a host-owned, pid-bound exception file in the daemon home.

Nested-command admission is also proven from host-side state (a live slot/overflow holder or a shim-written admission record under the baked home) instead of trusting the `AGENTPROTO_COMMAND_GUARD_ADMITTED` environment marker.
