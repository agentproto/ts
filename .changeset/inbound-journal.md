---
"@agentproto/runtime": minor
---

Journal every `/inbound/*` request (status, internal cause, error origin, latency) to a rotating 0600 JSONL file, publish the window it covers via `GET /inbound-journal` (an id older than the window is `unknown`, never `absent`), always log 5xx with their cause, and persist the `/inbound/:slug` dedup so a restart no longer re-accepts a redelivered id.
