---
"@agentproto/billing": minor
---

Caps can now be corrected after the call. `caps.reserve(event, price)` counts an estimate before the call (same atomic admission as `admit`); `caps.settle(event, price)` replaces it with the real cost once known (a stream cut short settles the cost of the tokens emitted; never refused, it reports the caps now crossed in `overruns`); `caps.release(key)` frees a reservation for a call that did not happen. All three are idempotent per key. New `SettleableCapStore` (`createMemoryCapStore` implements it), new `capSettlementContractCases` for store implementations, and `@agentproto/billing-postgres` gains `PostgresCapStore.settle/release` with migration 0007 (`cap_usage.state`).
