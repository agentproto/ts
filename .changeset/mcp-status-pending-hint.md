---
"@agentproto/runtime": patch
---

`mcp_imported_status` now carries `authRequired` (the alias and the sentence asking the person to connect it) for an OAuth import that holds no login yet, even before any connection attempt, instead of a silent `pending`.
