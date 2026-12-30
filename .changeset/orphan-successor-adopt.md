---
"@agentproto/runtime": patch
---

Allow an owner or ancestor session to recover orphaned children by declaring a successor and adopting them.

- `session_adopt` can be used by an owner/ancestor of the replaced session (not only the human operator) to name a successor (`to`) and re-parent live children.
- Succession/adoption authority checks accept an owner/ancestor in the session tree, while still refusing unrelated sessions.
- Existing handoff/continue-fresh lineage handover remains unchanged.

This covers the case where a supervisor stops (for example on cost cap) and its replacement is started later by an ancestor: the ancestor can adopt the live children onto the replacement so the replacement can reach them.
