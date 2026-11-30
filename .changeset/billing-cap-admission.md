---
"@agentproto/billing": minor
"@agentproto/billing-postgres": minor
---

Atomic cap admission (AIP-74 clause 11, A-CAP CAP4): `BillingCapStore` (`admit`, `get` on top of `CapMeter`), `createMemoryCapStore`, the canonical `capRequestHash` (SHA-256 over account, category, credits, provider cost), `CapsEngine.admit` (stored decision on replay before any cap, conflict on a changed hash, action cap refusal without a write, one atomic check-and-count for account and platform caps, alert-only actions recorded too), the `capAdmissionContractCases` suite, and in `@agentproto/billing-postgres` `PostgresCapStore` with migration 0005 (`cap_usage`, `cap_guard`).

`CapsEngine` gains the required `admit` method: a type-level change for an external implementer of that exported interface, deliberately `minor` because `createCaps` is its only producer.
