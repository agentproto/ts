---
"@agentproto/runtime": minor
---

`catchUp` is now writable on cron jobs: `cron_create`, `cron_update`, `POST /cron` and `PATCH /cron/:id` accept it, and `CronScheduler.update()` stores it on the targeted job so missed-fire catch-up can be forced on or off after creation.
