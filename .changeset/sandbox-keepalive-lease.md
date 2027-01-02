---
"@agentproto/runtime": minor
---

The daemon now keeps `keepAlive` sandbox boxes up: it renews their lease,
resumes one the provider paused, and emits `sandbox:unexpected-pause`.
