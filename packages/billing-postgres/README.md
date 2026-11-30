# @agentproto/billing-postgres

Postgres storage for AIP-49 wallet and AIP-74 billing.

- `applyMigrations(pool, { schema | tablePrefix, throughVersion })` applies the shipped SQL under an advisory lock, replayable.
- `PostgresOverdraftStore` implements `BillingOverdraftStore` from `@agentproto/billing`: an append-only history of account limits (tri-state: `0` prepaid, `null` unlimited, `undefined` host fallback).
  - `PostgresOverdraftStore.forPool(pool, options)` runs each change in its own transaction under the account row lock.
  - `PostgresOverdraftStore.forUnit(client, accountId, options)` joins the transaction of a running `withAccount` unit and refuses any other account.

The append-only guard is a trigger plus a `REVOKE` from `PUBLIC`. It protects against mistakes and other roles, not against the table owner: run the application as a role that does not own the tables.
