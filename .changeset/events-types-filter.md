---
"@agentproto/runtime": minor
---

`GET /events` accepts `?types=`, a comma-separated type filter evaluated server-side (entries ending in `.` or `:` are prefixes, others are exact types). Without it every frame is delivered as before; an unknown entry matches nothing without erroring. The `/events` handler now lives in `http/routes/events.ts` with the same origin guard, bearer gate and 25 s keep-alive.
