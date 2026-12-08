---
"@agentproto/runtime": minor
---

`app_run` accepts `bundles`, the same capability bundle ids as `agent_start.bundles`. Each id expands to imported MCP servers and skills on every agent the run spawns, so an app whose agents need an MCP server the app does not mount itself (a mail or browser server, for instance) can run through `app_run` instead of hand-written `agent_start` calls.
