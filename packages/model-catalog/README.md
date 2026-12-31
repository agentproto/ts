# @agentproto/model-catalog

A dependency-light (**zod-only**) unified model catalog for LLM, image, video,
audio and voice models — with a cost dispatcher, curation, pricing, and a
picker.

This is the OSS core. Downstream consumers layer their own policy on top:
`@agstudio/model-catalog` adds billing / access / BYOK; the `agentproto` CLI
adds a provider-key store and the `agentproto models` picker.

## Install

```bash
npm add @agentproto/model-catalog
```

## Subpaths

| Import | What |
| --- | --- |
| `@agentproto/model-catalog` | everything re-exported |
| `…/schema` | zod schemas + shared types (incl. `BillingUnit`, `CostMultipliers`) |
| `…/llm` · `…/image` · `…/video` · `…/audio` · `…/voice` | per-modality catalogs |
| `…/cost` · `…/pricing` | cost dispatcher + pricing helpers |
| `…/pricebook` | `createModelCatalogPriceBook()`: the provider cost (USD) of a metered event, for a usage pricer's `catalog` cost source |
| `…/curation` · `…/picker` | surfacing + selection helpers |
| `…/route-identity` | `parseModelRef`, `resolveLlmModelRoute`, `listRouterLlmRoutes` — vendor/product[@route] grammar and router enumeration |
| `…/byok` · `…/access` | policy hooks (debit decision, access evaluation) |

```ts
import { LLM_PRICING_CATALOG } from "@agentproto/model-catalog/llm"

const p = LLM_PRICING_CATALOG["claude-opus-4-8"]
//    → { inputPer1M, outputPer1M, provider, … }
```

### Price book for a usage pricer

`createModelCatalogPriceBook()` answers `cost(event) => { amount, currency: "USD" } | null`, the shape of the `PriceBook` that `@agentproto/billing/spend` takes for categories with `cost: { source: "catalog" }`. It quotes the provider cost before any margin (`calculateCost(...).baseCostUsd`) and ignores a per-model `overrideCreditCost` (a credit price is the pricer's job). The two packages do not import each other.

```ts
import { createPricer } from "@agentproto/billing/spend"
import { createModelCatalogPriceBook } from "@agentproto/model-catalog/pricebook"

const pricer = createPricer({ manifest, usage, priceBook: createModelCatalogPriceBook() })
pricer.price({ kind: "image", model: "nano-banana", units: 2, key, accountId })
// An LLM or a video with resolution/duration/mode multipliers carries its usage in `detail` (a billing `UsageEvent` field the pricer forwards to the book and the kit never reads):
pricer.price({ kind: "llm", model, key, accountId, detail: { kind: "llm", inputTokens, outputTokens } })
```

`units` is the number of outputs (image), clips (video) or characters/seconds (audio; `op: "characters" | "seconds"` picks, default the model's own billing unit). It fails closed: an unknown model, an LLM with no pricing row, a route with a variable (negative) price, or an event with no quantity answers `null`, which the pricer turns into an unpriced error and never a free action.

LLM pricing lookup is exact by default — a verbatim catalog key or exact
alias, or a canonical route ref (`opencode/gpt-5.4`, `vendor/product@requesty`,
…) resolved through its route table. An unknown id like `my-gpt-4o` cannot
silently fall through to another row via substring matching. A route that
only synthesizes `DEFAULT_PRICING` because the product has no pricing row of
its own (e.g. an unpriced custom route) is still unpriced; pass
`createModelCatalogPriceBook({ allowFuzzyLlm: true })` to opt into the legacy
substring fallback, or `unpricedLlm: "default-rate"` to explicitly accept the
catalog default rate.

Rows may carry prompt-length `tiers` (`[{ aboveInputTokens, inputPer1M,
outputPer1M, cacheReadMultiplier?, cacheWriteMultiplier? }]`) for models that
bill a higher rate once the prompt passes a threshold. `selectPricingTier(pricing,
promptTokens)` flattens a row to the rates for a given prompt length, and the
cost calculators bill the whole request at the tier its prompt falls in
(cache-read and cache-write input count toward that length).

OpenRouter routes may also carry an optional `endpoints` array of hosting
providers (`providerName`, `tag?`, `inputPer1M`, `outputPer1M`,
`cacheReadMultiplier?`, `cacheWriteMultiplier?`, `cacheWrite1hMultiplier?`,
`quantization?`, `available`, `status?`). This is additive/descriptive: the
route-level fields above remain the prices used by the cost helpers.

`llmProviderCost(pricing, usage)` computes the provider cost (USD, split by
input, cache-read, cache-write and output meter) of one LLM usage line from a
pricing row. It applies prompt-length `tiers`, and the returned
`LLMProviderCost` carries the flattened `pricing` row alongside the meter
costs and `productionCost`.

LLM pricing rows may carry the source-reported text capabilities
`supportsTools`, `supportsImageInput` and `reasoning` (absent = the source did
not publish that bit). `llmTextCapabilities(row)` projects one row to
`{ tools?, imageInput?, reasoning? }`, and `resolveLlmTextCapabilities(modelId)`
resolves a catalog id, alias or route reference to that projection
(`undefined` for an unknown model, `{}` for a known row with no capability
metadata). Resolution matches exact catalog keys/aliases and canonical route
refs; an unknown bare or direct ref does not inherit another model's
capabilities by substring, and a route priced only by the `DEFAULT_PRICING`
fallback with no capability metadata is not reported as a known row. OpenRouter, Requesty and HuggingFace route rows
carry these fields from their pinned snapshots; resolution never infers a
capability from the model id.

### Native batch pricing

`getProviderBatchFacet(provider)` reports native batch API capabilities.
`resolveBatchFacet(modelId)` reports the capabilities for an exact catalog
model or alias. An absent facet means the catalog has no confirmed
capabilities for that route. A facet with `supported: false` marks a
provider or route known to lack native batch.

Use `calculateLLMCost(modelId, usage, { billing: "batch" })` for native batch
usage. The catalog uses an explicit batch price when available and otherwise
derives an estimate from the provider multiplier and catalog rates.
Use an exact catalog ID or alias. Dated snapshots absent from the catalog
require an explicit alias or price before they can be priced in batch mode.
The price book accepts `billing: "batch"` on an LLM usage event. Use standard
pricing for local queue usage.

## License

MIT
