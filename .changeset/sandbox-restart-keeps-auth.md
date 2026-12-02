---
"@agentproto/runtime": patch
---

Restarting a sandbox session now re-sends the auth its spawn gave the box (or none), instead of re-deriving an api-key mode the spawn never had (#3071).
