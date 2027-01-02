---
"@agentproto/runtime": patch
---

Refuse a session row registered under a caller name the daemon reserves for itself (`POST /sessions/:id/touch` and `/opened-prs`).
