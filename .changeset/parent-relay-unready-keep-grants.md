---
"@agentproto/runtime": patch
---

Harden parent-relay grant handling around ingress restarts: an `unready` ingress proof (not yet computed) no longer revokes persisted public-origin grants; delivery and renewal fail closed while unready, and the grant works again once the same origin is re-proven. Normal expiry pruning still applies. Legacy grants persisted before public-origin binding (no `publicOrigin`, origin not attributable to an explicit `AGENTPROTO_PARENT_RELAY_URL` opt-in) are revoked at the first definitive ingress verdict (fail closed) instead of remaining unbound.
