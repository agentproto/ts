---
"@agentproto/runtime": patch
---

A follow or a sentinel no longer reopens a session stopped by a limit or a policy (`cost-cap-exceeded`, `context-hard-stop`, ...) or already replaced through `agent_start.succeeds`: the notice goes to the live successor, else to the live parent, else it is parked. `maxCostUsd` is now kept across a daemon restart and a session restart; after a cost-cap stop, an explicit restart grants the same amount again, counted from the cost at the restart.
