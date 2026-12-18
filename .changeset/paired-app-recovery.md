---
"@agentproto/runtime": patch
"@agentproto/pairing-host": patch
---

Keep app installation links, launch URLs, and scopes within the public gateway prefix. Retry paired browser reads once when the tunnel disconnects or is temporarily offline.

Re-arm idle pairing listeners at the minimum delay after a normal park timeout and count those timeouts in daemon diagnostics.
