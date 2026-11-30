---
"@agentproto/billing": patch
"@agentproto/billing-postgres": minor
---

Migration 0006 holds rule 22 of AIP-74 at the `account_limit` table (CHECK `account_limit_asset_form`, `^[A-Z0-9][A-Z0-9_]{1,79}$`, with a guard that fails clearly on existing lines that are not in the stored form), with real Postgres tests of the table and of the migration chain in table prefix mode, a runner guard test under `default_transaction_isolation=serializable`, and documentation on isolation and on the cap guards. `@agentproto/billing`: documentation only (why `CapsEngine.check` keeps its floating point tolerance while `admit` compares exactly).
