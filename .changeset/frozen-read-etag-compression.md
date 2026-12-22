---
"@agentproto/runtime": minor
---

Add strong ETags, conditional 304 responses and br/gzip compression to the remaining JSON read routes: `GET /sessions/:id`, `GET /sessions/:id/queue`, `GET /sessions/:id/capabilities`, `GET /sessions/:id/usage`, `GET /activities`, `GET /user-presets` and `GET /approvals`. The descriptor read keeps its full body, which includes the volatile `secondsSinceLastActivity` / `durationMs` fields, so its ETag changes when those change and a 304 will rarely hit on the unfiltered body; callers that want a stable validator can pass `?fields=` to exclude those fields.
