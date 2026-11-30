# @agentproto/billing-postgres

Postgres storage for AIP-49 wallet and AIP-74 billing.

- `applyMigrations(pool, { schema | tablePrefix, throughVersion })` applies the shipped SQL under an advisory lock, replayable.
- `PostgresOverdraftStore` implements `BillingOverdraftStore` from `@agentproto/billing`: an append-only history of account limits (`0` prepaid, an integer bound, the word `"unlimited"`; `undefined` when the account tier is absent or was removed by an entry. Never `null`).
  - `PostgresOverdraftStore.forPool(pool, options)` runs each change in its own transaction under the account row lock.
  - `PostgresOverdraftStore.forUnit(client, accountId, options)` joins the transaction of a running `withAccount` unit and refuses any other account.

The asset is normalised before use (AIP-74 rule 22): the `aip://49/` prefix is removed, spaces are trimmed and a bare three-letter code is upper-cased, so `aip://49/usd`, `USD` and `usd` are one asset. An asset is fiat when the normalised ref is exactly three letters A-Z, so `gem` is `GEM` and fiat: a credit is named `<ORIGIN>_<SYMBOL>` (`APP_CREDITS`, `XP`, `G3M`). A limit line on a fiat asset is refused with `FiatAssetLimitError` and nothing is written (migration 0004 holds the same test at the table); reads of a fiat asset answer absent. An empty or blank asset is refused.

Append only is kept by privileges first. Grant the application role `USAGE` on the schema, `SELECT`, `INSERT` and `UPDATE` on `account_row` (the store takes the account row lock with `SELECT ... FOR UPDATE`, which needs `UPDATE`), and only `SELECT` and `INSERT` on `account_limit`; never `UPDATE`, `DELETE` or `TRUNCATE` there, and do not make it the owner. Migration 0003 revokes those three from `PUBLIC`, which only neutralises what a role would inherit through `PUBLIC`. A trigger refuses a rewrite by a role that holds the privilege, the owner included, but the owner or a superuser can drop it.

Migration 0004 refuses to apply on a database that already holds a line on a fiat asset (written under 0003): it fails and rolls back, the schema stays at version 3. Clean the lines by hand (`ALTER TABLE ... DISABLE TRIGGER account_limit_no_rewrite`, `DELETE`, `ENABLE TRIGGER`) or recreate the development database.

Version 0003 was edited in place before the first publication: a development database that applied an earlier 0003 must be recreated.

The cap counters (`PostgresCapStore`, migration 0005: `cap_usage`, `cap_guard`) admit an action atomically: the guard rows of the shared scopes are locked in a fixed order inside a READ COMMITTED transaction, so the totals read under the lock are fresh even when the connection defaults to repeatable read or serializable. `add` takes the same locks (it records what already happened and checks nothing). The `cap_entry` table created by migration 0002 is no longer read and is left in place.

## The journal and the state

- `PostgresStoragePort.forPool(pool, { clock, schema | tablePrefix })` implements the AIP-49 `StoragePort` over migration 0001 (`journal_entry`, `lot`). The table constraints are the guard (`remaining >= floor`, `reserved <= remaining - floor`, `remaining <= original`, a lot created once, an event id written once); `repay` is refused unless the lot is short and stays at most 0.
  - One unit per account: `withAccount` takes a pool connection, opens a READ COMMITTED transaction and holds the account row (`SELECT ... FOR UPDATE`) until it ends, so two units on one account never interleave, on any connection or process. `commit` and `commitAcross` take the same lock (several accounts in sorted order). Reads and writes of the unit's async chain join its transaction; a refused `commit` inside a unit is rolled back to a savepoint and writes nothing, the unit stays usable. Another account inside a unit is refused.
  - A floor is stored in two columns: `floor_set` tells an absent floor (a normal lot, floor 0) from a `null` one (no bound, `floor` NULL) and from a number. `created_seq` is the journal `seq` of the event that created the lot, and `loadLots` answers in that order. Lot status and the spendable balance read the clock you pass; expiry is never written.
  - A replay by idempotency key is `loadEventsByKey` inside the unit (it is served by `journal_entry_key_idx`): a key already written finds its events and the caller writes nothing.
- `PostgresBillingStateStore.forPool(pool, { storage, schema | tablePrefix })` implements `BillingStateStore` over migration 0002 (`period`, `access_grant`, `payment`, `deferred_fact`). Pass the `PostgresStoragePort` it is written beside as `storage`: a write made inside one of its `withAccount` units joins that transaction, so periods, the payment link and deferred facts land with the journal or not at all. Without `storage` each write commits alone. `takeDeferred` removes and returns in one statement.

```ts
const storage = PostgresStoragePort.forPool(pool, { clock })
const state = PostgresBillingStateStore.forPool(pool, { storage })
```

### Known gaps and rules of use

- **`open_reservation` has no writer.** `reserve`, `capture` and `release` update `lot.reserved` but write nothing to `open_reservation`, so the sweep index of the hold engine (`storeContractCases`, the global sweep of stale holds) sees nothing. Consequence: a reservation imported into `lot.reserved` (a migration from another store, or a hold taken by any path that does not go through this port) has no row, the sweep never finds it, and that capacity stays locked for good. Any import must settle or release its holds before the switch, or wait for a writer (insert on `reserve`, delete on the last `capture`/`release` of a hold, in the same transaction as `apply`; tracked in an issue). The per-account `sweep` of the hold engine reads the journal and is not affected.
- **The guard judges each event, not the net of the commit.** The CHECK constraints of migration 0001 are immediate, so `[burn X, release X]` on a lot where X is still reserved is refused (SQLSTATE 23514) after the burn, while `[release X, burn X]` is accepted; the in-memory reference validates the net of the commit and accepts both. The hold engine never emits the refused order (`settle` writes `capture`, which lowers `remaining` and `reserved` together, then `release`). Making the CHECKs `DEFERRABLE INITIALLY DEFERRED` would remove the gap; that is a migration and is tracked in an issue.
- **Amounts are validated before any write.** An amount, expiry, floor or time that is not a safe integer is refused with a `RangeError`, so no lot out of range can make `loadLots` or `spendableBalance` throw.
- **Connections.** Every `withAccount` holds one pool connection from its first statement until it ends, and a unit waiting for a busy account holds its connection while it waits. Size the pool above the number of concurrent units, or a full pool of waiting units starves the one that would release the lock. Two instances (or two pools) over one database on the same account are two connections: a unit of the first that calls the second on the same account waits for itself and never ends. Call the same instance inside a unit, which joins it.
- **`putPayment` writes once.** The same account again is a replay and changes nothing; another account is refused, because a refund or a dispute names only the movement and would otherwise follow a rewritten link to the wrong journal. (`InMemoryBillingState` overwrites.)
- A failed statement caught inside a unit aborts its transaction; the unit's `COMMIT` is then answered `ROLLBACK`, and `withAccount` throws rather than report a success.
- `PostgresOverdraftStore` and `PostgresCapStore` are separate stores with their own connection handling.

Tests need a database: `BILLING_PG_URL=postgres://... pnpm --filter @agentproto/billing-postgres test` runs the storage, holds, transfer and BILL contract cases over these two classes, plus two-connection concurrency, replay and conservation tests. Without the variable they are skipped.
