---
"@agentproto/runtime": patch
"@agentproto/worktree": patch
---

Serialize guarded package installations across daemons, record queue and execution times, and make command admission refusals terminal for worktree setup. Emit a single slow-provisioning event after five minutes, including scheduler wait.
