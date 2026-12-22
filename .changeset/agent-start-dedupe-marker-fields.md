---
"@agentproto/runtime": minor
---

`agent_start` with `fields: [...]` now always keeps `deduped: true` and `dedupeSource` when the call reused an existing session instead of spawning one, as the default, `full: true` and HTTP answers already did. Both stay absent on a real spawn.
