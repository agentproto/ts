---
"@agentproto/sandbox-e2b": minor
"@agentproto/cli": minor
---

Adds `agentproto sandbox watch <id>`, an external watchdog for an e2b box. It announces the box down after three consecutive bad measurements, then cold-restarts it at most once per cooldown. It announces recovery once health and history checks pass, and reports what it tried if the restart fails.

Use a time-limited `sandbox watch hold` for deliberate pauses, restores, and activations. A fresh in-box hold marker also works while the box is running. Gaps caused by a sleeping or offline watcher host and provider API outages are inconclusive. The watchdog retries undelivered notices, including when a configured notification command times out.
