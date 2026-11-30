# @agentproto/billing-postgres

Postgres storage for AIP-49 wallet and AIP-74 billing.

- `applyMigrations(pool, { schema | tablePrefix, throughVersion })` applies the shipped SQL under an advisory lock, replayable.
- `PostgresOverdraftStore` implements `BillingOverdraftStore` from `@agentproto/billing`: an append-only history of account limits (`0` prepaid, an integer bound, the word `"unlimited"`; `undefined` when the account tier is absent or was removed by an entry. Never `null`).
  - `PostgresOverdraftStore.forPool(pool, options)` runs each change in its own transaction under the account row lock.
  - `PostgresOverdraftStore.forUnit(client, accountId, options)` joins the transaction of a running `withAccount` unit and refuses any other account.

Append only is kept by privileges first. Grant the application role `USAGE` on the schema, `SELECT`, `INSERT` and `UPDATE` on `account_row` (the store takes the account row lock with `SELECT ... FOR UPDATE`, which needs `UPDATE`), and only `SELECT` and `INSERT` on `account_limit`; never `UPDATE`, `DELETE` or `TRUNCATE` there, and do not make it the owner. Migration 0003 revokes those three from `PUBLIC`, which only neutralises what a role would inherit through `PUBLIC`. A trigger refuses a rewrite by a role that holds the privilege, the owner included, but the owner or a superuser can drop it.

Version 0003 was edited in place before the first publication: a development database that applied an earlier 0003 must be recreated.
