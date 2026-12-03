---
"@agentproto/runtime": patch
"@agentproto/sentinel": patch
---

Slim the largest MCP tool declarations and add a curated `antigravity` surface profile.

`agy acp` (Antigravity) applies a per-session budget on MCP tool declarations and, once over it, keeps the smallest serialized tools — evicting the control-plane tools whose schemas are the biggest (`agent_start`, `session_*`, `message_*`, `policy_*`, `task_*`). Move the long per-field prose of those tools to `tool_help` and advertise opaque nested schemas where the detail is rarely needed, so the declarations shrink substantially (e.g. `agent_start` ~17.9 KB → ~8.7 KB, `policy_attach` ~9.4 KB → ~1.3 KB, `session_tree` ~3.4 KB → ~1.2 KB).

An Antigravity spawn now mounts the daemon self-gateway with `?profile=antigravity` (eager), a curated supervision/control set that excludes the bulky `cron_*`/`workflow_*`/`app_*`/tunnel/admin families, keeping the whole eager surface under the observed ~54 KB budget. Other harnesses are unchanged. A budget-guard test fails if the antigravity surface or its largest tool creeps back up.
