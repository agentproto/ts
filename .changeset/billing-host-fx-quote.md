---
"@agentproto/billing": minor
---

Host fx rates and durable checkout quotes. `fx` accepts `{ source }` next to a number, resolved at start-up from `defineBillingManifest(def, { fxRates })` (positive finite, fail-fast, frozen copy). `openQuotedCheckout` stores an immutable quote before the rail call; a payment fact carrying `quote` converts at that quote after any restart, and a missing or mismatching quote is refused and owed. `BillingStateStore` gains optional `putQuote` and `getQuote`.
