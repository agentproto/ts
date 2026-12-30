---
"@agentproto/runtime": minor
---

`approval_cancel` also lets a session on the declared `succeededBy` chain of an ended session withdraw that session's pending request when both carry the same agent identity, the card names no operator and every middle link's current or frozen identity matches. Lineage succession now freezes the source agent identity as `succeededByAgentId`. Consume, decisions and the operator override are unchanged.
