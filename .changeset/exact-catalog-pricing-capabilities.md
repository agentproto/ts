---
"@agentproto/model-catalog": minor
"@agentproto/catalog-sync": minor
---

LLM pricing is now exact by default, including route variants and published text capabilities.

- `createModelCatalogPriceBook()` resolves LLM ids only by exact catalog key or exact alias by default. Substring matches such as `my-gpt-4o` or `opencode/gpt-5.4` no longer silently price as another model; pass `{ allowFuzzyLlm: true }` to restore the legacy substring lookup.
- OpenRouter route resolution now includes a pinned variant (`:free`, `:batch`, `:nitro`, `:tee`, provider pin, …) in its lookup key. A variant with its own row prices from that row and a variant without one has no price instead of falling back to the base model.
- `llmProviderCost` and its `LLMProviderCost` type are exported from the package root and the `llm` subpath; the helper computes provider cost for one usage line from a pricing row, applying prompt-length tiers and cache rates.
- LLM pricing rows now publish source-reported `supportsTools`, `supportsImageInput` and `reasoning` fields. `llmTextCapabilities(row)` and `resolveLlmTextCapabilities(modelId)` expose them through the public API, and the OpenRouter, Requesty and HuggingFace generators emit the fields from their pinned snapshots without inferring values from model ids.
