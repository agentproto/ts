---
"@agentproto/cli": minor
"@agentproto/runtime": minor
---

Daemon command targets now resolve the same way `agentproto serve` does: an explicit `--port` or `AGENTPROTO_DAEMON_PORT` wins, then the home's configured `daemon.port`, then the default 18790. The daemon's `/health` reports which agentproto home it serves, and CLI writes now refuse to modify a daemon that serves another home unless the caller explicitly targeted it. The same check now covers tool calls forwarded by `mcp-bridge`, `app serve`, `app dev` and `mcp-app`; a tool the daemon declares read-only is never refused, and only a tool of unknown access is treated as a write. Read-only CLI verbs and an explicitly named remote target are not checked. An invalid `AGENTPROTO_DAEMON_PORT` prints a one-line error instead of a stack trace.
