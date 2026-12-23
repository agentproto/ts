---
"@agentproto/cli": patch
---

`agentproto mcp-bridge` serves the last known tool list when the daemon takes more than 3 s to answer `tools/list`, then refreshes it in the background and sends `notifications/tools/list_changed` if it differs. A host such as Claude Desktop no longer drops the connector when the daemon is slow after a restart. Tool calls are never cached.
