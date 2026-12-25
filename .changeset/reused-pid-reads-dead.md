---
"@agentproto/runtime": patch
---

A session whose pid now belongs to another process is no longer reported as alive. The daemon records which boot (and, on Linux, which process start time) a session's pid belongs to, and `processAlive` checks it, so after a reboot a reused pid reads as dead. Sessions saved before this change keep the previous pid-only answer.
