---
"@agentproto/wallet": minor
"@agentproto/billing": minor
---

The `repay` journal verb (AIP-49 amendment, AIP-74 O5): it raises a short lot's remaining and nothing else. The storage guard STORE-REPAY-GUARD refuses a repay on a lot whose floor is not negative or null, and one that would pass the remaining above 0. Reference storages enforce it, and the storage contract gains the case.
