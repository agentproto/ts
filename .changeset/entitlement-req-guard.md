---
"@agentproto/runtime": patch
---

Experimental: the entitlement reader refuses what it cannot enforce. After the signature has verified, a malformed `req` (not a non-empty list of distinct names), or `useUntil` / `device` present but not named in `req`, is `malformed`; any other well formed `req` is refused as `unsupported` ("the entitlement needs a newer agentproto"). An entitlement with none of these claims is read as before.
