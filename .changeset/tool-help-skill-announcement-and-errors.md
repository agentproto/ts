---
"@agentproto/runtime": patch
"@agentproto/mcp-server": patch
"@agentproto/manifest": patch
"@agentproto/sentinel": patch
"@agentproto/skill-pack-agentproto": patch
---

Clearer tool guidance and fewer misleading error messages: `tool_help {name:"approval_decide_delegated"}` now returns a full doc for the delegate-profile tool; `task_update` documents its allowed status moves (including why direct `pending` → `done` is refused) in the schema, family doc and long doc, and the refusal explains how to go through `in_progress`/`task_claim`; `sentinel_watch`'s `types` schema and docs name the `session` provider's three event types and how unknown types are refused; `self_inspect`'s `agent_not_found` message lists the paths searched and the available agent ids; `manifest` resolve errors explain missing inline `id` fields and unavailable `ref` resolution in user terms instead of `invalid id 'undefined'` / `no resolveRef provided in context`; the MCP Skills extension only announces the `skill-file` resource template when the caller has at least one servable skill, and `skill_get`'s unknown-skill error lists the visible imported skills (or says there are none). The `agentproto` skill states the daemon's port is configurable (default 18790), says where to discover it, and points to installing the whole skill pack when sibling skills are missing.
