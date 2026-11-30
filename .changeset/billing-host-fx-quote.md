---
"@agentproto/billing": minor
---

AIP-74 E4, E5, E7. `defineBillingManifest(def, { fxRates })` takes the host's rates as decimal strings only (canonical form, a number or an invalid value is refused, collisions, anchor key and unused keys refused, `fxRates` wins over `fx`), and the handle carries `ratesDigest`. `BillingDeps.quotes` (`{ get(movement), timeoutMs? }`) lets a host freeze a rate: a fact strictly before `expiresAt` converts at the quoted rate, any unusable quote is ignored, and a failing `get` gives `{ status: "uncertain", reason: "quote_unavailable" }` with nothing written (`webhookStatus` answers 503). Conversions round on exact decimals with one floor.
