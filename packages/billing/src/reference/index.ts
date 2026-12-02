/**
 * The reference implementation of the billing ports, in memory.
 *
 * agentproto ships the ports, the logic and the contract cases; it does not
 * store anything. Each host implements the ports with its own persistence and
 * proves it with `@agentproto/billing/contract-tests`. These classes are what
 * each port asks, written plainly, and they pass the whole suite: read them as
 * the specification in code, run them in tests, or use them in a single
 * process that needs no durability.
 *
 * - `InMemoryStorage` (over a shared `MemoryStore`, one instance per
 *   connection): the journal, `StoragePort`.
 * - `InMemoryTransactionalStore`: one object that is both the `StoragePort`
 *   and the `BillingStateStore`, the state writes enlisting in the running
 *   unit. The wiring to copy when journal and state share one transaction.
 * - `InMemoryBillingState`: a `BillingStateStore` that does not enlist.
 * - `MemoryOverdraftStore`: the account-limit log, `BillingOverdraftStore`.
 * - The cap meter is `createMemoryCapMeter` in `@agentproto/billing/spend`.
 *
 * Every write runs `assertCommitGuard` (re-exported here and from the package
 * root), the guard a host's own implementation calls the same way.
 */
export { MemoryStore, InMemoryStorage, type InMemoryStorageOptions } from "./storage.js"
export { InMemoryTransactionalStore } from "./transactional.js"
export { InMemoryBillingState } from "./state.js"
export { MemoryOverdraftStore } from "./overdraft.js"
export { assertCommitGuard, CommitGuardError, type CommitGuardCode } from "@agentproto/wallet"
