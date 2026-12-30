---
"@agentproto/runtime": minor
---

Queue: deliver several waiting prompts as one turn. `session_queue_deliver` accepts `queueIds` (instead of `queueId`), and `POST /sessions/:id/queue/deliver` takes `{ ids }`. At most one interrupt, queue order, each typed message keeps its envelope, each session-sent prompt its sender, and attachments stay. The answer lists `delivered`, `remaining` (with a reason) and `gone`; a batch whose turn cannot start goes back to the queue whole. Both deliver-now forms are now refused while a harness compacts its context on its own.
