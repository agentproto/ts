---
"@agentproto/runtime": patch
---

`app_run` now gives the sessions it starts the same AGENT.md opt-in as `agent_start`, so a `write` or `approve` tool an app exposes under a name its agent lists is visible to that agent. Nothing else widens: an undeclared name stays refused and an opted-in write tool still needs its approval.
