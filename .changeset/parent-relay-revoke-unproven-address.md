---
"@agentproto/runtime": patch
---

Revoke sandbox parent-relay grants whose public origin is no longer proven. A relay grant minted from the proven public-origin fallback (env, `ingress.publicUrl` or tunnel) is now bound to that exact origin and persisted with it; when the ingress proof is lost, the address changes or disappears, or the proof expires, the grant is revoked immediately and by the sweep instead of being renewed, and further relay requests are refused. Explicit `AGENTPROTO_PARENT_RELAY_URL` grants keep their existing opt-in behavior.
