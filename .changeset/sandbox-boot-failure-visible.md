---
"@agentproto/runtime": patch
---

A failed sandbox boot is kept as a visible error session (status, lastError and an `[error]` transcript line) instead of being forgotten and disappearing from every listing.
