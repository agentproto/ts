---
"@agentproto/billing": patch
"@agentproto/billing-postgres": minor
---

Migration 0006 holds rule 22 of AIP-74 at the `account_limit` table (CHECK `account_limit_asset_form`, `^[A-Z0-9][A-Z0-9_]{1,79}$`, with a guard that fails clearly on existing lines that are not in the stored form), and the migration runner and the overdraft append now open their transactions in READ COMMITTED (a connection defaulting to repeatable read or serializable took its snapshot before the lock), covered by a concurrent-migrators test under `default_transaction_isolation=serializable`.

`@agentproto/billing`: documentation only (why `CapsEngine.check` keeps its floating point tolerance while `admit` compares exactly).
