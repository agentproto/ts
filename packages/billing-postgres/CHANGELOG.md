# @agentproto/billing-postgres

## 0.1.0

### Minor Changes

- 5d764ac: Migration 0006 holds rule 22 of AIP-74 at the `account_limit` table (CHECK `account_limit_asset_form`, `^[A-Z0-9][A-Z0-9_]{1,79}$`, with a guard that fails clearly on existing lines that are not in the stored form), with real Postgres tests of the table and of the migration chain in table prefix mode, a runner guard test under `default_transaction_isolation=serializable`, and documentation on isolation and on the cap guards. `@agentproto/billing`: documentation only (why `CapsEngine.check` keeps its floating point tolerance while `admit` compares exactly).
- 2245d66: Atomic cap admission (AIP-74 clause 11, A-CAP CAP4): `BillingCapStore` (`admit`, `get` on top of `CapMeter`), `createMemoryCapStore`, the canonical `capRequestHash` (SHA-256 over account, category, credits, provider cost), `CapsEngine.admit` (stored decision on replay before any cap, conflict on a changed hash, action cap refusal without a write, one atomic check-and-count for account and platform caps, alert-only actions recorded too), the `capAdmissionContractCases` suite, and in `@agentproto/billing-postgres` `PostgresCapStore` with migration 0005 (`cap_usage`, `cap_guard`).

  `CapsEngine` gains the required `admit` method: a type-level change for an external implementer of that exported interface, deliberately `minor` because `createCaps` is its only producer.

- 16dacba: An account limit on a fiat asset is refused (AIP-74 O8, rule 22 fiat form: exactly three letters A-Z after normalisation): `appendAccountLimit` throws `FiatAssetLimitError` for a value, `unlimited` or a removal and writes nothing, in `MemoryOverdraftStore` and `PostgresOverdraftStore`; migration 0004 adds the matching CHECK on `account_limit.asset`. Reads of a fiat asset answer absent (`undefined`, `[]`).
- b51a500: `@agentproto/billing-postgres` gains the production adapters of the journal and the state: `PostgresStoragePort` (the AIP-49 `StoragePort` over migration 0001: journal append, lot projection, one unit per account under the account row lock, `commitAcross` with sorted locks, the table constraints as the floor guard) and `PostgresBillingStateStore` (the `BillingStateStore` over migration 0002, enlisted in the running unit's transaction when built with the storage). `@agentproto/billing/testing` now exports `REFERENCE_MANIFEST`, so a store's own suite can run the transfer and BILL cases.
- 15498cc: R8 minimal contract for the overdraft limit: `BillingOverdraftStore` (get, append, list history; the author `setBy` and a safe-integer `setAt` are required) with the limit written as an integer (0 prepaid) or the word `"unlimited"` (never null, AIP-74 O8), and an entry that removes the account tier, an in-memory reference store, and `@agentproto/billing-postgres` with migration 0003 (append-only `account_limit` history behind the account row lock) and `PostgresOverdraftStore.forPool` / `forUnit` (the latter joins a running unit and refuses another account).

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [5d764ac]
- Updated dependencies [2245d66]
- Updated dependencies [9605304]
- Updated dependencies [2bd50ce]
- Updated dependencies [1ca1547]
- Updated dependencies [1ca1547]
- Updated dependencies [1ca1547]
- Updated dependencies [279ec60]
- Updated dependencies [16dacba]
- Updated dependencies [1f4fe0d]
- Updated dependencies [b51a500]
- Updated dependencies [15498cc]
- Updated dependencies [42097ac]
- Updated dependencies [bcb4cc2]
- Updated dependencies [74c625f]
- Updated dependencies [1e4fb2d]
- Updated dependencies [1fa5e9f]
- Updated dependencies [5d45a08]
- Updated dependencies [d4fc593]
  - @agentproto/billing@0.4.0
  - @agentproto/wallet@0.4.0
