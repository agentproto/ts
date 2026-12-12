---
"@agentproto/runtime": minor
---

Protect supervisors, pending approvals and explicit human validation waits during idle cleanup. Repeated ACP restarts reuse a live successor, and concurrent exclusive label requests cannot both start. Idle task owners receive a reminder after an hour by default, configurable via task metadata.
