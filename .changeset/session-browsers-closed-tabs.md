---
"@agentproto/runtime": patch
---

`GET /sessions/:id/browsers` now keeps closed tabs that were never recorded: each session's last known tab snapshot (host, title, opened/closed timestamps, thumbnail and recording paths) is stored in a bounded, durable history and merged into closed rows, so tabs stay visible with their full data after they close or the daemon restarts.
