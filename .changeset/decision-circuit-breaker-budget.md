---
"@agentproto/decision": minor
---

Add a per-judge circuit breaker, the latency budget check and the `configuration-error` abstention reason to the decision ladder.

Distinguish judge configuration failures from outages and retain circuit causes, rule identities, and pack provenance in decision records.
