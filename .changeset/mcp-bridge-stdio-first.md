---
"@agentproto/cli": patch
---

`agentproto mcp-bridge` answers the host's stdio `initialize` before it reaches the daemon. The daemon connection is made in the background with retry and backoff: a slow daemon no longer makes the host time out the server (about 30 s), a daemon that is down at startup no longer makes the bridge exit 1, and a daemon restart is recovered without restarting the host. Requests made before the daemon is connected wait up to `AGENTPROTO_MCP_READY_TIMEOUT_MS` (default 120000) and then fail with a clear MCP error.
