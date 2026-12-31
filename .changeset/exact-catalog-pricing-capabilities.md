---
"@agentproto/model-catalog": minor
"@agentproto/catalog-sync": minor
---

LLM pricing is now exact by default, including route variants and published text capabilities.

- `createModelCatalogPriceBook()` resolves LLM ids only by exact catalog key/alias or canonical route-table reference by default. Substring matches such as `my-gpt-4o` no longer silently price as another model, route refs such as `opencode/gpt-5.4` or `vendor/product@requesty` price from their own route tables, and route resolution that only falls back to `DEFAULT_PRICING` for an unpriced product (e.g. a custom route with no pricing row or override) stays unpriced unless `unpricedLlm: "default-rate"` is set; pass `{ allowFuzzyLlm: true }` to restore the legacy substring lookup.
- OpenRouter route resolution now includes a routing variant (`:free`, `:batch`, `:nitro`, `:tee`, …) in its lookup key. A variant with its own row prices from that row and a variant without one has no price instead of falling back to the base model. An inference-provider pin (e.g. `:azure`) continues to resolve the base model row.
- `llmProviderCost` and its `LLMProviderCost` type are exported from the package root and the `llm` subpath; the helper computes provider cost for one usage line from a pricing row, applying prompt-length tiers and cache rates.
- LLM pricing rows now publish source-reported `supportsTools`, `supportsImageInput` and `reasoning` fields. `llmTextCapabilities(row)` and `resolveLlmTextCapabilities(modelId)` expose them through the public API, and the OpenRouter, Requesty and HuggingFace generators emit the fields from their pinned snapshots without inferring values from model ids.
