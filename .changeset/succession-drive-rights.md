---
"@agentproto/runtime": patch
---

A declared, authorized succession now carries drive rights. Retiring a session with a successor also records the lineage succession and moves its live and resumable children; the owner gate admits the declared successor of a dead ancestor; `succeeds` is accepted from the session an operator retired the root in favor of; a restarted child whose parent is dead re-parents to that parent's live declared successor.

Retiring a session that had a parent in favor of a root successor also places that successor under the retired row's parent (the same shape as `agent_start.succeeds`).

The task ledger applies the same rule: the declared successor of a no longer live task creator (manager rights) or owner (owner rights) may update the task and link approvals, and reach the replaced root's board. A live predecessor's successor gets nothing.
