---
"@agentproto/billing": patch
---

`debtLotId` and `resolveLimit` now take the canonical asset ref: a lowercase or `aip://49/`-prefixed spelling names the same lot and the same limit as the canonical form. The fiat-asset reads of the journal (payment, reclaim) and the fiat declaration also use the canonical ref.
