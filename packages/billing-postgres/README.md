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
