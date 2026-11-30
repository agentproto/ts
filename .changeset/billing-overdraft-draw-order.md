---
"@agentproto/billing": minor
---

**Breaking (pre-1.0 minor).** `debit` and `holds` draw lots in one shared order: owned lots first, overdraft lots last (a lot with a negative floor, `null` being the unbounded one), then soonest expiry, then oldest. The order was expiry then oldest, separately copied in each engine; a debt lot older than the owned credits could be drawn first. The order now lives in one function, `drawOrder` (with `availableOn`, `ownedOn` and `isOverdraftLot`), exported from `@agentproto/billing/spend`, and the check before the call shares it: `canPay` (what `preflight` runs) counts the payer's lots through the same function, so the affordability check and the draw it authorizes read the journal one way. New case `BILL-OVERDRAFT-ORDER`.

Migration for a host: nothing to do unless an account already holds lots with a negative floor next to owned lots of the same asset. Amounts never change, only which lot a burn or reserve lands on: owned credits are consumed before any overdraft headroom, where an older debt lot used to be drawn before newer owned credits. Code that attributes spend by lot id (reports, expiries, per-lot restrictions) can see a different lot charged for the same amount.
