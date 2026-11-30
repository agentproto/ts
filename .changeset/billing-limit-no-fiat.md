---
"@agentproto/billing": minor
"@agentproto/billing-postgres": minor
---

An account limit on a fiat asset is refused (AIP-74 O8, rule 22 fiat form: exactly three letters A-Z after normalisation): `appendAccountLimit` throws `FiatAssetLimitError` for a value, `unlimited` or a removal and writes nothing, in `MemoryOverdraftStore` and `PostgresOverdraftStore`; migration 0004 adds the matching CHECK on `account_limit.asset`. Reads of a fiat asset answer absent (`undefined`, `[]`).
