---
"@agentproto/runtime": patch
---

Stabilize the tunnel boot-retry test by waiting for the tunnel to reach its active state after the retry timer fires, instead of relying on a fixed number of event-loop flushes to cover the real workspace I/O between the timer and the provider start.
