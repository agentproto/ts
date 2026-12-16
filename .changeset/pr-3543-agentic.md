---
"@agentproto/cli": patch
---

Add a dev-only `pair-any-verb.mts` script that drives arbitrary `agentproto <verb>` invocations (or raw HTTP requests) against a paired host's daemon through the existing pairing loopback bridge, without `pair exec`'s verb whitelist.
