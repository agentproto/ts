# @agentproto/model-intel

## 0.4.7

### Patch Changes

- d49e43b: Map variable OpenRouter pricing to an explicit `variablePricing` flag: expose cache/reasoning metadata when supplied, treat 0/0 placeholders on variable-priced routes as unpriced (not free) in pricing, diffing, snapshots, usage and billing fallback paths, and label them as "variable pricing" in CLI and UI renderers.

## 0.4.6

### Patch Changes

- Updated dependencies [47e0e0f]
  - @agentproto/quota@0.6.0

## 0.4.5

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [19030aa]
- Updated dependencies [0223ee2]
  - @agentproto/quota@0.5.0

## 0.4.4

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/quota@0.4.1

## 0.4.3

### Patch Changes

- Updated dependencies [f4a1f64]
  - @agentproto/quota@0.4.0

## 0.4.2

### Patch Changes

- Updated dependencies [7811321]
  - @agentproto/quota@0.3.0

## 0.4.1

### Patch Changes

- Updated dependencies [e301b84]
- Updated dependencies [e301b84]
  - @agentproto/quota@0.2.0

## 0.4.0

### Minor Changes

- 449ab6f: Move the AIP-67 quota API to the new `@agentproto/quota` package. `@agentproto/model-intel` keeps `diffCatalog` and re-exports the quota API as deprecated aliases; `@agentproto/runtime` imports quota symbols from `@agentproto/quota`.

### Patch Changes

- 8d53429: Add model lists with selectors, ordering and composition. A seeded `zero-cost` list (catalog price 0/0) replaces the free-model predicates, and the runtime enforces one generic `modelPolicy` (`allow`/`block` over list ids, set on `agent_start`) at spawn, `setModel`, restart and rotation instead of any free-versus-paid rule. Also, `getEnrichment` now tags zero-priced LLMs `price:zero` on both the explicit and inferred paths. The runtime gains a `~/.agentproto/model-lists.json` store plus `model_list_save`, `model_list_list`, `model_list_delete` and `model_list_resolve` MCP tools.
- 8d53429: Add model lists with selectors, ordering and composition. The new `zero-cost` list (seed: catalog price 0/0) replaces every free-model predicate in the runtime, and `getEnrichment` now tags zero-priced LLMs `price:zero` on both the explicit and inferred paths. The runtime gains a `~/.agentproto/model-lists.json` store plus `model_list_save`, `model_list_list`, `model_list_delete` and `model_list_resolve` MCP tools. `@agentproto/model-intel` reuses an internal `isZeroPriced` helper for the same rule.
- Updated dependencies [449ab6f]
  - @agentproto/quota@0.1.0

## 0.3.0

### Minor Changes

- 7bf4955: Add `diffCatalog` (pure catalog-snapshot diff: appeared/removed/priceChanged/freeToPaid/paidToFree) to `@agentproto/model-intel`, and a `catalog_diff` MCP tool in `@agentproto/runtime` backed by a persisted snapshot store — plus a `model-catalog-watch` app (daily cron routine + workflow: sync → diff → gate → free-model digest).
- 7bf4955: Add `diffCatalog` (pure catalog-snapshot diff: appeared/removed/priceChanged/freeToPaid/paidToFree) to `@agentproto/model-intel`, a persisted-baseline `catalog_diff` MCP tool to `@agentproto/runtime`, and ship the `model-catalog-watch` bundled app (daily cron routine + `watch` workflow: sync → diff → gate → free-model digest) in `@agentproto/apps`.

## 0.2.0

### Minor Changes

- c6ddf99: Add a Moonshot balance quota reader (`createMoonshotQuotaReader`) and a pure Codex `rate_limits` parser (`quotaFromCodexRateLimits`).

## 0.1.0

### Minor Changes

- 1962319: Add `@agentproto/model-intel`: the AIP-67 `QuotaStatus` shape with a mandatory `basis`, the never-throw `QuotaReader` contract, and a reader registry.
- 1962319: Add `@agentproto/model-intel`: the `quota/v1` `QuotaStatus` shape with a mandatory `basis`, the never-throw `QuotaReader` contract, a reader registry, and two core readers — `quotaFromAnthropicHeaders` (parses Anthropic's documented rate-limit headers) and `createOpenRouterQuotaReader` (reads OpenRouter `/key` quota). Unknown is omitted, never fabricated.
