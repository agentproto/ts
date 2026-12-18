---
"@agentproto/wallet": patch
---

`selectLotsForSpend` no longer treats a lot whose partition has no spec as spendable on the asset's `spendableOn`; such a lot is excluded from spend plans.
