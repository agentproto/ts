---
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

Include the full queued prompt `text` (next to the existing `preview`) in `session_queue_list` and `GET /sessions/:id/queue`, so clients can reopen a queued message for editing.
