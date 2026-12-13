---
"@agentproto/model-host": minor
---

Add three optional driver capabilities: `ServeDriver.listOffers()` with the `MachineOffer` type (price with explicit currency, availability, quota absent when unknown), `ServeDriver.remove()` distinct from `stop` (state `absent` after remove), and `HourlyPricing.billedPhases` with the pure `billedSeconds()` and `hourlyCostByPhaseEur()` helpers. The fake driver implements them.
