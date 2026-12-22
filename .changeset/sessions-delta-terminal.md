---
"@agentproto/runtime": patch
---

`GET /sessions?since=` now includes sessions that reached a terminal state (error, killed, reaped, boot failure) after `since`, even when `lastActivityAt` did not move. A client following the delta no longer keeps such a session as `starting` forever.
