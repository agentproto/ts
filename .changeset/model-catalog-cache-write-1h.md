---
"@agentproto/model-catalog": minor
"@agentproto/catalog-sync": minor
---

Bill 1-hour prompt-cache writes at their own rate. `LLMPricing` (and its tiers) gain `cacheWrite1hMultiplier`; `LLMUsageBreakdown` / `CostUsage` gain `cacheCreation1hInputTokens`, counted apart from `cacheCreationInputTokens` (5-minute writes); a new `llmProviderCost(row, usage)` prices any route row, and a route without a 1-hour rate bills 1-hour writes at its 5-minute rate. The Requesty and OpenRouter route tables now carry the 5-minute and 1-hour write multipliers from their public model lists, and the Anthropic page parser reads the "1h cache writes" column. Also adds `OPENCODE_ENDPOINT_URLS`, the single place for the OpenCode Zen / Go base URLs, pinned against the source's published `api`.
