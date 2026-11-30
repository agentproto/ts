---
"@agentproto/billing": minor
"@agentproto/billing-postgres": minor
---

R8 minimal contract for the overdraft limit: `BillingOverdraftStore` (get, append, list history) with a tri-state limit (0 prepaid, null unlimited, undefined host fallback), an in-memory reference store, and `@agentproto/billing-postgres` with migration 0003 (append-only `account_limit` history behind the account row lock) and `PostgresOverdraftStore`.
