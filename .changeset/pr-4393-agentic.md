---
"@agentproto/runtime": patch
---

Pin system time in the cron scheduler one-shot catch-up test so its `yesterday` assertion no longer depends on the current calendar year crossing a year boundary.
