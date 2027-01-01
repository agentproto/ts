---
"@agentproto/runtime": patch
---

Record the scheduled slot and trigger for cron runs. Each run now stores `scheduledAt` and jobs expose `lastScheduledAt` and `lastTrigger` so a catch-up fire after downtime can be distinguished from an on-time or manual run.
