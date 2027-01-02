---
"@agentproto/model-catalog": minor
"@agentproto/catalog-sync": minor
---

Hugging Face Inference Providers' per-host rates reach the catalog as
`LLMPricing.endpoints[]`, so a Hugging Face route answers the same per-host view
as an OpenRouter one (tool, HTTP and CLI) with no provider special case.

- `llm:huggingface` now keeps the fields its public keyless `/v1/models` panel
  publishes per host: `providerName` (the human name, alongside the slug already
  used as the `:slug@huggingface` pin), `cacheReadMultiplier` (the host's
  cache-read rate as a ratio of its own input) and `quantization`. It also
  stamps `fetchedAt` per wire id through the `fetched-at` ledger
  (`ledger/llm-huggingface.json`), hashed over the rows themselves — the date
  those prices last CHANGED, not the date of the sync run.
- `route-identity` projects every priced live host onto `LLMPricing.endpoints[]`
  (`providerName`, `tag` = the pin slug, prices, cache ratio, quantization,
  `available`) plus `endpointsAsOf` from that stamp.
- Requesty is documented as publishing no per-host breakdown: its public
  `/v1/models` has one price per route and no provider, and its per-model routes
  404. No rows are invented for it; its route-level retention/training/geo
  fields are per route, not per host.
