---
"@agentproto/wallet": minor
"@agentproto/billing": minor
---

The billing ports are self-sufficient for an implementer: agentproto ships the ports, the logic and the contract suite, and names no database.

- `assertCommitGuard(have, events, nowMs)` (wallet, re-exported by billing): the guard every `StoragePort` write runs, as a pure function with a typed `CommitGuardError` (`duplicate_event`, `lot_exists`, `repay`, `overdraw`, `negative_hold`). It judges each event in commit order, not the net of the commit, and refuses an event id repeated inside one commit. The reference stores use it, so they now refuse what a store with row constraints refuses.
- `@agentproto/billing/reference`: the in-memory stores (`InMemoryStorage`, `MemoryStore`, `InMemoryTransactionalStore`, `InMemoryBillingState`, `MemoryOverdraftStore`) as a public reference implementation. `@agentproto/billing/testing` keeps re-exporting them.
- New contract suites in `@agentproto/billing/contract-tests`: `storeConcurrencyContractCases` (STORE-CONC at two connections, and STORE-CONC-TX for a state store that joins the journal's transaction), `billingStateContractCases` and `overdraftStoreContractCases`. `storageContractCases` gains STORE-EVENT-ONCE and STORE-GUARD-ORDER: a host store that validates only the net of a commit now fails them.
