---
"@agentproto/wallet": minor
"@agentproto/billing": minor
"@agentproto/billing-postgres": patch
---

Billing storage ports are self-sufficient: `@agentproto/wallet` exports the pure `assertCommitGuard`/`CommitGuardError` every `StoragePort` write runs, `@agentproto/billing/reference` ships the in-memory reference stores, and `@agentproto/billing/contract-tests` adds the per-account unit (`storeConcurrencyContractCases`), state and account-limit-log contract suites. `@agentproto/billing-postgres` only updates its in-memory comparison test to expect the shared per-event guard.
