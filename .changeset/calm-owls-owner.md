---
"@agentproto/billing": patch
---

Fix a double mint: a payment fact of an already recorded movement that names another owner is now a `conflict` (nothing is written), as rule 2 of AIP-74 requires. `applyPayment` looked for the movement's fiat mint only on the account of the new fact, so the same movement with another owner minted a second time on the other account. The movement's recorded account is now read first (`state.paymentAccount`). Not breaking: the `conflict` outcome keeps its shape and gains two optional fields, `recordedAccountId` and `receivedAccountId`; a host that treats `conflict` as an alert needs no change. New conformance case `BILL-PAY-OWNER`.

New conformance case `BILL-PAY-COUPON-100` pins rule 42: a payment brought to zero by a 100 % coupon is a full-price payment (a zero-amount fiat lot, a full period, its includes), not a trial, and the core does not limit how many trials one owner opens. The reference manifest gains one offer, `plan-promo-trial`, for it.
