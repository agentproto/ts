---
"@agentproto/cli": minor
"@agentproto/runtime": minor
---

Daemon command targets now resolve the same way `agentproto serve` does: an explicit `--port` or `AGENTPROTO_DAEMON_PORT` wins, then the home's configured `daemon.port`, then the default 18790. The daemon's `/health` reports which agentproto home it serves, and CLI writes now refuse to modify a daemon that serves another home unless the caller explicitly targeted it.
