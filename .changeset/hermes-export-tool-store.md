---
"@agentproto/runtime": patch
---

Closing a Hermes session, or resuming one in a terminal, no longer makes Hermes 1.x redo the end of an update. Both ran `hermes` on the session's private home without naming the operator's tool store, so Hermes took its shared install for outdated. They now set `HERMES_RUNTIME_DIR` like the session itself does.
