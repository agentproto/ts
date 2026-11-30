---
"@agentproto/billing": minor
"@agentproto/billing-postgres": minor
---

R8 minimal contract for the overdraft limit: `BillingOverdraftStore` (get, append, list history; the author `setBy` and a safe-integer `setAt` are required) with the limit written as an integer (0 prepaid) or the word `"unlimited"` (never null, AIP-74 O8), and an entry that removes the account tier, an in-memory reference store, and `@agentproto/billing-postgres` with migration 0003 (append-only `account_limit` history behind the account row lock) and `PostgresOverdraftStore.forPool` / `forUnit` (the latter joins a running unit and refuses another account).
