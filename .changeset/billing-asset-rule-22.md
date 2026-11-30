---
"@agentproto/billing": minor
"@agentproto/billing-postgres": minor
---

Asset refs follow AIP-74 rule 22 as amended (agentproto#216): `normalizeLimitAsset` removes the lower-case `aip://49/` prefix, upper-cases ASCII only, and requires `^[A-Z0-9][A-Z0-9_]{1,79}$` for EVERY ref, so `app_credits`, `APP_CREDITS` and `aip://49/app_credits` are one asset and a ref that fails (`AIP://49/x`, non-ASCII, `_X`, one character, a separator) is refused with the new `InvalidLimitAssetError` before the fiat test, reads included; migration 0006 adds the matching CHECK with a guard on existing rows. The migration runner and the overdraft append now open their transactions in READ COMMITTED (a connection defaulting to repeatable read or serializable took its snapshot before the lock), covered by a serializable concurrent-migrators test.
