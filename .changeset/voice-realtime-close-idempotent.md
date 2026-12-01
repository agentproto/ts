---
"@agentproto/voice": patch
---

Make the realtime session `close()` idempotent: a second call reuses the first, so it no longer re-reads usage after the final record was delivered or closes the provider twice.
