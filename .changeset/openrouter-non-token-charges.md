---
"@agentproto/model-catalog": patch
"@agentproto/catalog-sync": patch
---

Record the charges an OpenRouter route bills besides its token rates: the sync now emits `surcharges` (per search, per request, per image / audio / internal-reasoning token) and keeps a price key it does not model as `kind: "unknown"` instead of dropping it, so a cost bounded from the catalog is not under-estimated.
