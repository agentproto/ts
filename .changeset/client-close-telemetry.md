---
"@agentproto/pairing": minor
"@agentproto/pairing-host": patch
"@agentproto/secrets": minor
"@agentproto/acp": patch
---

Say why a pairing channel ended. The WebSocket adapter now reports the close code and reason (or the local reason, such as a keepalive timeout or a decrypt failure) instead of a bare `transport.closed`. The pairing client keeps a small local journal of how its channels ended (close code and reason, keepalive, decrypt error, page lifecycle events, a channel left open by a page or worker that died) and seals it into its next hello. The daemon writes each entry to its log as `[pairing] client-close-reason …`. Diagnostic only; older clients and daemons ignore it.
