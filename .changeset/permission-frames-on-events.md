---
"@agentproto/runtime": minor
---

`GET /events` now carries `permission.requested` and `permission.resolved` frames for requests parked in the pending-permissions inbox, including multi-field questions and teardown cancellations. The requested frame carries only `permissionId`, `sessionId` and optional `toolName` (never the request text or raw tool input, so clients read `GET /permissions?sessionId=` once on the frame); the resolved frame carries `decision` (`approve`, `deny` or `cancelled`).
