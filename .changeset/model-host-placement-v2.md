---
"@agentproto/model-host": minor
---

Placement v2: `decidePlacement` picks a hot replica with room (same conversation keeps its replica), else a qualified per-token lane (with a wake-a-replica flag above the break-even throughput), else a wake on the fallback ladder with the route's wait/fail rule. Exports `breakEvenRequestsPerHour`, `requestCostEur` and a configurable request profile. `planPlacement` is unchanged.
