---
"@agentproto/runtime": patch
---

Keep permanent sessions and the ownership lineage of live or restarting children available after daemon startup, even when a workspace exceeds its ordinary session history limit.

Resolve older sessions by ID from durable history and carry ownership and prompt grants through named permanent-session handoffs.
