---
"@agentproto/runtime": minor
---

Apply agent manifest tool filters to imported MCP servers it names

An agent's `{kind: mcp, server}` tool items now take effect for `app_run` and `agent_start({agentId|agentPath})`: a whole-server item (no `allow`) mounts the full imported server, `allow` / `deny` narrow it. When a capability bundle mounts the same import, both filters apply (a tool must pass both: allow lists intersect, deny lists union).
