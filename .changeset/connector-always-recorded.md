---
"@agentproto/runtime": patch
---

Phone connection door: a connector that was started is always recorded, so the next start can stop it if the daemon is killed. On Linux its identity could still be unreadable right after the spawn, and the record was then skipped without a word. It is now read again for a moment, and a connector that cannot be recorded is stopped at once and the opening fails. Where the daemon cannot identify any process, not even itself, the door still opens as before and says that the connector will not be cleaned up.
