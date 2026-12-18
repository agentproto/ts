---
"@agentproto/runtime": minor
---

Add `cron_get`: read one scheduled job's complete record with its `health` projection and live run state (`running`, `runningSessionId`). `GET /cron/:id` now reports the same `health` and run state alongside the job.
