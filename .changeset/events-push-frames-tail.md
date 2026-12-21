---
"@agentproto/runtime": minor
---

`GET /events` now carries `session.created`, `session.state`, `session.ended`, `approval.requested` and `approval.resolved` frames (forwarded from the internal session event bus, minimal fields), so clients can react to changes instead of re-reading lists. `GET /sessions/:id/events?tail=N` returns the last N records of a session's transcript, read from the end of the file, with `hasMore`.
