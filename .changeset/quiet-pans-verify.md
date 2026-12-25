---
"@agentproto/runtime": patch
---

Add the offline verification of a signed app entitlement (experimental, compact JWS signed with Ed25519). Nothing calls it yet. It refuses, after the signature has verified, an entitlement whose `req` (the claims a reader must enforce) is malformed (`malformed`) or well formed (`unsupported`, "the entitlement needs a newer agentproto"): this reader enforces no named claim yet, and `useUntil` or `device` without being listed in `req` is malformed. An entitlement with none of these is read as before.
