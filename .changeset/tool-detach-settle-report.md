---
"@agentproto/runtime": patch
---

Wait for a tool job's settle listeners before unsubscribing its wait adapter, so a settle report is queued before cleanup runs and is always observable when cleanup finishes.
