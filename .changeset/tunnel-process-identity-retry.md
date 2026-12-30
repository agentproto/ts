---
"@agentproto/runtime": patch
---

Tunnel starts retry reading the connector process identity for a bounded time, save a late identity when it arrives, and never adopt or signal a process without a recorded identity or whose recorded identity does not match.
