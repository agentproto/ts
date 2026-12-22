---
"@agentproto/runtime": minor
---

Add an opt-in HTTP request timing log line: set `AGENTPROTO_REQUEST_TIMING=1` (optionally `AGENTPROTO_REQUEST_TIMING_SAMPLE=<0..1>`) to log one `[request-timing]` line per sampled request on `res.finish`, with method, templated route, status, duration, response bytes and event-loop delay p50/max. Off by default.
