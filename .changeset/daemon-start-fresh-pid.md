---
"@agentproto/cli": patch
---

Make daemon reloads resilient to launchd's transient `5` (I/O error) as well as `37` (busy) with a bounded, growing back-off, and stop reporting a daemon `start` as successful when the only `/health` answer comes from the outgoing pid.
