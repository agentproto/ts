---
"@agentproto/runtime": patch
---

The `ui://` resource of an installed app now serves `index.mcp.html` when it sits next to `ui.path`. An app whose web page is a small shell plus hashed asset files ships that self-contained copy for MCP hosts, which render the resource in a sandbox that cannot fetch sibling files; the web page (`GET /apps/:id/ui`) is unchanged.
