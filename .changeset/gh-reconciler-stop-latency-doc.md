---
"@agentproto/runtime": patch
---

Document that the egress reconciler's stop function can wait up to the `gh` call timeout (15 s) when a child ignores the abort.
