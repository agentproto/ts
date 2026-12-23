---
"@agentproto/runtime": minor
---

Stop the once-a-minute wiring sweep from blocking the daemon. Each follow, sentinel and parked follow digest it checked called `registry.get(id)`, which rebuilds a cross-session index over every session. The sweep now uses the new `registry.peek(id)`, which resolves the same row without the read-time projections.
