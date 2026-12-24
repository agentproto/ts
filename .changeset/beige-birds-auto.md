---
"@agentproto/runtime": minor
---

Mount no daemon tools for an agent whose agentproto server allows none. An AGENT.md item `{ kind: mcp, server: agentproto, allow: [] }` (or an allow list its deny names empty) now gives the session no daemon gateway mount, on `app_run` / `agent_start` and on workflow agent steps, instead of the whole gateway with an "empty allowlist, not applied" warning. A bare `tools: []` or no `tools` key is unchanged.
