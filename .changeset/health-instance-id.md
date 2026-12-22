---
"@agentproto/runtime": minor
---

`GET /health` now includes `instanceId`, an opaque id generated once per daemon state directory and persisted there, so clients can distinguish daemon instances behind the same origin across restarts and reinstalls. `daemon_health` reports the same persisted `instanceId`. The field is additive; old clients ignore it.
