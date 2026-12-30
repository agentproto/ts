---
"@agentproto/runtime": patch
---

When a session cannot be opened from an owner opening, the bridge no longer adds its own notice: the session app gets the reason in the error and says it once.
