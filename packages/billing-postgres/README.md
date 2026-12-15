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

### Behavior and rules of use

- **`open_reservation` index.** `reserve` inserts `(account_id, hold_id, occurred_at)` (idempotent per hold) and `capture`/`release` delete it once a hold's reserve total is fully settled by captures/releases, in the same transaction as `apply()`. `listOpenReservations()` returns the global index ordered by `occurred_at, account_id, hold_id`, so the hold engine's global sweep works on Postgres.
- **Lot bounds are commit-time guards.** Migration 0008 replaces the 0001 immediate lot CHECKs with a `DEFERRABLE INITIALLY DEFERRED` constraint trigger (while keeping `reserved >= 0` immediate). A commit whose intermediate updates are transient but whose final lot state is valid is accepted; a final state that overdraws or violates a floor/reserved bound is still refused at commit (SQLSTATE 23514).
- **Amounts are validated before any write.** An amount, expiry, floor or time that is not a safe integer is refused with a `RangeError`, so no lot out of range can make `loadLots` or `spendableBalance` throw.
- **Connections.** Every `withAccount` holds one pool connection from its first statement until it ends, and a unit waiting for a busy account holds its connection while it waits. Size the pool above the number of concurrent units, or a full pool of waiting units starves the one that would release the lock. Two instances (or two pools) over one database on the same account are two connections: a unit of the first that calls the second on the same account waits for itself and never ends. Call the same instance inside a unit, which joins it.
- **`putPayment` writes once.** The same account again is a replay and changes nothing; another account is refused, because a refund or a dispute names only the movement and would otherwise follow a rewritten link to the wrong journal. (`InMemoryBillingState` overwrites.)
- A failed statement caught inside a unit aborts its transaction; the unit's `COMMIT` is then answered `ROLLBACK`, and `withAccount` throws rather than report a success.
- `PostgresOverdraftStore` and `PostgresCapStore` are separate stores with their own connection handling.

Tests need a database: `BILLING_PG_URL=postgres://... pnpm --filter @agentproto/billing-postgres test` runs the storage, holds, transfer and BILL contract cases over these two classes, plus two-connection concurrency, replay and conservation tests. Without the variable they are skipped.

**Asset refs, rule 22 as amended (this paragraph replaces what the asset paragraph above says about trimming spaces and upper-casing three-letter codes).** The asset is normalised by rule 22 of AIP-74 in three steps: the `aip://49/` prefix is removed (lower case only, any other scheme is refused), the rest is upper-cased in ASCII only (no Unicode case mapping), and the whole result must match `^[A-Z0-9][A-Z0-9_]{1,79}$`. Every ref is normalised, not only currencies: `app_credits`, `APP_CREDITS` and `aip://49/app_credits` are one asset and one history. A ref that fails (empty, one character, a leading `_`, a `:`, `/`, `-` or space, a non-ASCII character such as `ı`, `ſ`, `ß`, `ﬁ`) is refused with `InvalidLimitAssetError` on every call, reads included, and nothing is written. An asset is fiat when the normalised ref is exactly three letters A-Z (`gem` is `GEM`); a credit is named `<ORIGIN>_<SYMBOL>` (`APP_CREDITS`, `XP`, `G3M`, `3M`). Migration 0006 holds the same pattern at the table; it fails and rolls back on a database that already holds a line not in the stored form (clean it by hand with `DISABLE TRIGGER account_limit_no_rewrite`, or recreate the development database).

**Cap guards.** `PostgresCapStore.add` cannot know whether a platform cap exists, so it ALWAYS locks the `platform` guard row: every `record` of every account serializes on that one row, even with no platform cap configured. That is the conservative reading of CAP4 (every writer that affects a total takes part) and a throughput cost to know about.
