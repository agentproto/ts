---
"@agentproto/runtime": patch
---

A cron prompt job that fires while its target session is mid-turn no longer drops the tick. The prompt is queued and delivered when the turn ends, with a per-slot dedupe key so one slot never queues twice, and the run is recorded as "tick queued". A job that auto-pauses now tells the session its prompt targets when it has no owner session, instead of staying silent.
