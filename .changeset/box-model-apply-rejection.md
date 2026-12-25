---
"@agentproto/runtime": minor
---

A session running in a sandbox no longer shows the requested model when the box could not apply it: the host now records the model that really runs and returns the same warning as for a local session. The compact `agent_start` answer carries `modelApplyRejection`.
