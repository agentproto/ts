---
"@agentproto/billing": minor
---

Overdraft in the manifest and the payment path (AIP-74 O3, O8, O11, O12): an optional `overdraft` block (per asset limits) at the application and the offer tier, validated against the declared assets; `resolveLimit` / `accountLimit` walk account, open offers (smallest wins), application, and count a dispute as 0; `debtLotId` and `planCompensation` extinguish a standing debt in the same commit as the payment that lands credits (burn on owned unrestricted lots, expiring first, plus a `repay` on the debt lot).
