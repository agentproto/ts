---
"@agentproto/billing-postgres": minor
"@agentproto/billing": patch
---

`@agentproto/billing-postgres` gains the production adapters of the journal and the state: `PostgresStoragePort` (the AIP-49 `StoragePort` over migration 0001: journal append, lot projection, one unit per account under the account row lock, `commitAcross` with sorted locks, the table constraints as the floor guard) and `PostgresBillingStateStore` (the `BillingStateStore` over migration 0002, enlisted in the running unit's transaction when built with the storage). `@agentproto/billing/testing` now exports `REFERENCE_MANIFEST`, so a store's own suite can run the transfer and BILL cases.
