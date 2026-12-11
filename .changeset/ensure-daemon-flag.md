---
"@agentproto/cli": minor
---

`agentproto mcp-bridge --ensure-daemon` and `agentproto mcp-app <appId> --ensure-daemon`: launch `agentproto daemon start` once (detached, file lock, no second daemon on a healthy port) when `GET /health` fails; `mcp-app` waits up to 20 s at the first tool call, then returns a clear error.
