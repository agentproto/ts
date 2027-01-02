---
"@agentproto/model-catalog": minor
"@agentproto/catalog-sync": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Per-hosting-provider prices reach the surfaces a caller reads. The catalog has
carried `LLMPricing.endpoints[]` (provider, routing tag, input/output price,
cache multipliers, quantization, availability) since #3584, but nothing exposed
them, and nothing said how old they were.

- `LLMPricing.endpointsAsOf` is the ISO date those rows were last observed to
  CHANGE, stamped per route through the existing `fetched-at` ledger
  (`catalog-sync` gains `ledger/llm-openrouter-endpoints.json`). A refresh that
  reads the same rates keeps the committed date, so the value reports the age of
  the panel instead of the date of the last sync run.
- `GET /catalog/models?providers=true`, the `catalog_models` MCP tool's
  `providers: true`, and `agentproto models --providers` now return those rows
  per route: `endpoints[]` (`provider`, `tag`?, `inPer1M`, `outPer1M`,
  `quantization`?, `available`) plus `endpointsAsOf`. Off by default, so every
  existing payload is unchanged.
- Generic: whatever source fills `endpoints[]` for a route shows up in all three
  surfaces, and a route with no per-host panel omits the fields.
- `catalog_models` keeps working for ids an adapter spells as
  `<router>/<vendor>/<product>`: `resolveRoutePricingRow` resolves that form (and
  the canonical `vendor/product@route` one) to the pricing row, so the CLI can
  print the hosts of an id exactly as the adapter declares it.
