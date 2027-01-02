# @agentproto/model-catalog

## 0.23.0

### Minor Changes

- 76a6214: Evaluate a data requirement per host: normalized regions, the router's zero-retention list, and an admitted/refused verdict with the reason for every refusal.

  An entry describes an access; the hosting provider behind a router is a different axis, chosen per call and published only as a machine-readable list. This adds the pieces needed to judge it:

  - `inferenceRegions` / `storageRegions` on a hop, normalized to a closed `RegionCode` set, with the free-text geography kept beside them. A region requirement is an INCLUSION: every published code, processing and storage, must be inside the permitted list, so a host published `["eu", "us"]` is refused by `["eu"]` and `global` never satisfies a specific region. An unpublished geography stays `unknown`.
  - `zdr.generated.ts`, written by the new `scripts/catalog-sync/sync-zdr.mjs` from OpenRouter's public key-less zero-retention list, keyed on the endpoint tag that `LLMPricingEndpoint.tag` also carries. `safety_retention` is kept per (model, tag) because the source states it per row, and the layer is trusted 7 days: past that, retention is `unknown` again.
  - `satisfiesRequirement` and `evaluateHosts`: per host, the admitted/refused verdict, the unmet reasons (`retention_unknown`, `retention_above_cap`, `training_unknown`, `training_not_denied`, `region_unknown`, `region_not_permitted`, `zdr_not_listed`, `zdr_safety_retention`), and the source with its read date behind every fact. An unknown never satisfies a requirement it touches, and a router's own training setting is reported apart from the host's.

- 9e39c3f: Add `@agentproto/model-catalog/data-policy`: a versioned registry of where an inference request and its context go, resolved per access rather than per model.

  `route-identity` already separates who built a model from how we reach it, but two accesses to the same model can carry different data terms. The new subpath adds one entry per access (`route` + `accessKind` + `tier` + optional model, endpoint, inference provider and region), each stating the hops the request traverses, what is retained, whether it is used for training, and the public source and read date of every fact. `resolveDataPolicy()` picks the entry from the effective access a launch resolved; `launchDataPolicyPreview()` returns the facts a surface can render, with the registry version and the entry's expiry. `dataPolicyQuery()` builds that lookup from a resolved access, and looks a loopback endpoint up as a relay of unknown provenance unless on-device inference is attested. `validateDataPolicyRegistry()` makes a stated fact without a cited source, two entries claiming the same access, or an entry published beyond its 30-day stable / 7-day volatile window a build failure, and `dueForReview()` lists the entries a daily pass must re-read. A fact no public source establishes stays `unknown`.

- 0af3623: `mergeDataRequirement(finer, coarser)` merges two levels of a data requirement
  into the one both name: the shorter retention, `training: deny` if either level
  asks, the intersection of the permitted geography, a zero-retention endpoint if
  either asks. A field the two levels share nothing on is a contradiction and
  refuses, instead of being dropped as if no level had demanded it — two disjoint
  region lists merge to an empty list, which no host satisfies.

  A level is checked and normalized before it is merged. Region codes are read
  whatever their case (`EU` and `eu` are one region) and leave in the registry's
  spelling; a retention that is not a non-negative integer, a code outside the
  vocabulary, a `training` value other than `deny` and an unknown field are
  refused with an error naming the field, never merged into a requirement that
  would admit a host nobody allowed. `validateDataRequirement` gained the same
  checks, plus `canonicalRegionCodes` and `normalizeRegionCode` for a caller that
  compares region codes itself.

  The rule holds where a requirement is judged, not only where it is merged:
  `satisfiesRequirement` reads a mixed-case region list the same way, so a
  requirement spelled `EU` admits a host published as `eu`. A malformed shape
  (`regions: null`, a bare string, a list of numbers, a level that is not an
  object) is reported as a validation problem instead of being thrown out of the
  validator as a `TypeError`.

  `evaluateHosts` now judges a merged requirement as it stands, so a region
  contradiction reaches the hosts as `region_not_permitted` rather than throwing.

- 4119b17: LLM pricing is now exact by default, including route variants and published text capabilities.

  - `createModelCatalogPriceBook()` resolves LLM ids only by exact catalog key/alias or canonical route-table reference by default. Substring matches such as `my-gpt-4o` no longer silently price as another model, route refs such as `opencode/gpt-5.4` or `vendor/product@requesty` price from their own route tables, and route resolution that only falls back to `DEFAULT_PRICING` for an unpriced product (e.g. a custom route with no pricing row or override) stays unpriced unless `unpricedLlm: "default-rate"` is set; pass `{ allowFuzzyLlm: true }` to restore the legacy substring lookup.
  - OpenRouter route resolution now includes a routing variant (`:free`, `:batch`, `:nitro`, `:tee`, …) in its lookup key. A variant with its own row prices from that row and a variant without one has no price instead of falling back to the base model. An inference-provider pin (e.g. `:azure`) continues to resolve the base model row.
  - `llmProviderCost` and its `LLMProviderCost` type are exported from the package root and the `llm` subpath; the helper computes provider cost for one usage line from a pricing row, applying prompt-length tiers and cache rates.
  - LLM pricing rows now publish source-reported `supportsTools`, `supportsImageInput` and `reasoning` fields. `llmTextCapabilities(row)` and `resolveLlmTextCapabilities(modelId)` expose them through the public API, and the OpenRouter, Requesty and HuggingFace generators emit the fields from their pinned snapshots without inferring values from model ids.

- ad8f80d: Per-hosting-provider prices reach the surfaces a caller reads. The catalog has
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

- 415e1d1: Hugging Face Inference Providers' per-host rates reach the catalog as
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
    `/v1/models` has one price per route and no provider, and its per-model routes 404. No rows are invented for it; its route-level retention/training/geo
    fields are per route, not per host.

### Patch Changes

- 95c5305: Record the charges an OpenRouter route bills besides its token rates: the sync now emits `surcharges` (per search, per request, per image / audio / internal-reasoning token) and keeps a price key it does not model as `kind: "unknown"` instead of dropping it, so a cost bounded from the catalog is not under-estimated.

## 0.22.2

### Patch Changes

- ca53b80: Sync generated catalog data from the pinned provider sources.

## 0.22.1

### Patch Changes

- 79f2be7: Sync generated catalog data from the pinned provider sources.

## 0.22.0

### Minor Changes

- 47e0dfa: Add `gpt-image-2.6-sunburst` (OpenAI GPT Image 2.6 Sunburst, served by OpenRouter) to the image catalog. It accepts up to 16 reference images and is not agent-visible, so it is only used when chosen explicitly; default image lists and routing are unchanged. Its per-image `baseCost` is a reference value; real billing is per token.

  The `referenceImages.fieldName` union (in `ImageModelDefinition`, `ImageReferenceImagesSchema` and the catalog-sync image generator) now also accepts `"input_references"`, the request field OpenRouter uses for reference images.

- d49e43b: Map variable OpenRouter pricing to an explicit `variablePricing` flag: expose cache/reasoning metadata when supplied, treat 0/0 placeholders on variable-priced routes as unpriced (not free) in pricing, diffing, snapshots, usage and billing fallback paths, and label them as "variable pricing" in CLI and UI renderers.

### Patch Changes

- 63da4cd: Sync generated catalog data from the pinned provider sources.

## 0.21.0

### Minor Changes

- 92c7ad7: Add per-provider OpenRouter endpoint pricing metadata, including cache multipliers, quantization and availability, while keeping existing route-level pricing fields unchanged.

### Patch Changes

- 14fd16d: Sync generated catalog data from the pinned provider sources.
- c037e3e: Sync generated catalog data from the pinned provider sources.

## 0.20.0

### Minor Changes

- 4697000: Add the Command Code ACP harness with API-key profiles, model selection, and session cost reporting.

### Patch Changes

- 13bf660: Sync generated catalog data from the pinned provider sources.

## 0.19.1

### Patch Changes

- 1f81d2d: Sync generated catalog data from the pinned provider sources.
- 1de6db6: Refresh all provider snapshots in the catalog-sync workflow, make the sync test report readable on coloured output, drop timestamp-only churn in generated files, and pin the cache-write test to Requesty routes that still exist.

## 0.19.0

### Minor Changes

- f14cc9f: Expose batch capabilities, versioned references, normalized status, and per-item structured output errors. Add native batch metadata and usage pricing to the model catalog. Store inference endpoint batch records in the shared batch registry with fallback reads for existing records.

### Patch Changes

- 47e0e0f: Add a Mistral quota reader: `quota status` now reports the monthly coding-agent and API budgets (`vibe-month`, `api-month`) of Mistral API-key profiles from the billing budget endpoint, with the amount used, the cap, the currency and the reset date. Refresh the Mistral model list and prices: add the models now served (including `mistral-large-4-0`, `zai-glm-5-4`, `zai-glm-5-3-flash`, `deepseek-v4-1-flash-1017` and the Voxtral transcribe and text-to-speech 3 models) and drop the ids Mistral no longer lists. Mistral prices now come from the public La Plateforme price list (OpenRouter only for ids it does not carry), every alias is priced as the model it bills as, and the models served under the Vibe budget carry `subscriptionIncluded: ["mistral-vibe"]`. The retired Devstral placeholder rows are gone. The `mistral-vibe` harness now declares the models Vibe's own catalog offers (read by catalog-sync from `/v1/model-catalog?surface=vibe-code`, with their list price and cost relative to Mistral Large 4) instead of a hand-written list. A bare model id the catalog does not know yet is now accepted by a profile's allow-list when the requested route is the profile's own endpoint, so a model newer than the running build no longer needs a vendor prefix.

## 0.18.0

### Minor Changes

- f2a780e: Bill 1-hour prompt-cache writes at their own rate. `LLMPricing` (and its tiers) gain `cacheWrite1hMultiplier`; `LLMUsageBreakdown` / `CostUsage` gain `cacheCreation1hInputTokens`, counted apart from `cacheCreationInputTokens` (5-minute writes); a new `llmProviderCost(row, usage)` prices any route row, and a route without a 1-hour rate bills 1-hour writes at its 5-minute rate. The Requesty and OpenRouter route tables now carry the 5-minute and 1-hour write multipliers from their public model lists, and the Anthropic page parser reads the "1h cache writes" column. Also adds `OPENCODE_ENDPOINT_URLS`, the single place for the OpenCode Zen / Go base URLs, pinned against the source's published `api`.

### Patch Changes

- ec159f9: Regenerate the native Anthropic price table from the public pricing page (keyless): every row now carries `cacheWrite1hMultiplier`, so 1-hour cache writes on native Claude routes are no longer billed at the 5-minute rate. Correct the Requesty generator comments: its `/v1/models` endpoint is public.
- b5c61ba: Sync generated catalog data from the pinned provider sources.

## 0.17.6

### Patch Changes

- f6d0d13: Sync generated catalog data from the pinned provider sources.

## 0.17.5

### Patch Changes

- d0dd0df: Sync generated catalog data from the pinned provider sources.

## 0.17.4

### Patch Changes

- af78dae: Sync generated catalog data from the pinned provider sources.

## 0.17.3

### Patch Changes

- a9c5361: Sync generated catalog data from the pinned provider sources.

## 0.17.2

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.17.1

### Patch Changes

- 7b7be14: Sync generated catalog data from the pinned provider sources.
- d4fc593: Weekly dependency refresh (minor-patch).

## 0.17.0

### Minor Changes

- 42ab0c0: add `createModelCatalogPriceBook` (`@agentproto/model-catalog/pricebook`): the provider cost of a metered event as a price book for a usage pricer; add the opaque `detail` field to billing's `UsageEvent` so a price book can read structured usage (token counts)

### Patch Changes

- 4b307d0: use neutral names in comments, docs, examples and tests

## 0.16.2

### Patch Changes

- 537e9ef: Sync generated catalog data from the pinned provider sources.

## 0.16.1

### Patch Changes

- b84d691: Sync generated catalog data from the pinned provider sources.

## 0.16.0

### Minor Changes

- 98a217c: Price the models the `copilot-cli` harness runs from GitHub Copilot's own price list, synced automatically like the other vendors. New `scripts/catalog-sync/sync-copilot.mjs` (picked up by the weekly `run-all.mjs`) reads `data/tables/copilot/models-and-pricing.yml` and the promo footnotes of `models-and-pricing.md` in github/docs and writes `copilot-pricing.generated.ts`: `mai-code-2`, `mai-code-2-flash`, `mai-code-1.1-flash` and the dotted ids (`claude-sonnet-5.5`, `claude-haiku-5.5`, ...) that no native vendor sync spells that way. Native generators still win on any id they also price. Rows carry `priceSource: "github-copilot"`, cache-read/write ratios and prompt-length tiers. New optional `LLMPricing.promo` (`until` + `then`) and `effectivePricing()`: a dated promo (MAI Code 2: $0.50/$2.50 until 2027-05-17, $1/$5 from that day) resolves to its standard price on its own, in `resolvePricing*` and `agentproto models`. If the source is unreachable or its layout changes, the sync keeps the committed file and exits 2 with the reason.

  `agentproto models`: a model with no price now prints `price n/a: <reason>` (and `priceNote` in `--json`) instead of a blank; `copilot-cli` models are `runnable` when the adapter is ready (its own login), not "unavailable" for lack of a provider key.

### Patch Changes

- ed6759b: Add the newest OpenAI and Google models: GPT-Live 1.1, Realtime 2.1, transcribe/translate models, Gemini 3.8 Live and TTS, Gemini 3.8/3.6 Flash, 3.5 Flash Lite and the Gemini 4 family.
- 9c1faeb: Sync generated catalog data from the pinned provider sources.
- fdb4d55: Fix the `google/gemini-live` audio catalog entry: its `providerId` pointed at `gemini-2.5-flash-preview-tts`, a TTS-only model the bidirectional Live API refuses (only `*-live-*` models take realtime audio in and out); it now carries `gemini-3.1-flash-live-preview`, the model the studio voice engine runs, and `DEFAULT_GEMINI_LIVE_MODEL` follows.
- 8fe3dd3: Add the `audio:openai-live` generator: OpenAI live/realtime audio ids now auto-sync from the pinned `/v1/models` snapshot (weekly catalog-sync workflow) into `OPENAI_LIVE_MODELS`, like the LLM halves. Capabilities + pricing stay curated in `AUDIO_MODEL_CATALOG` — each synced id carries `needsCuration` until a curated entry claims it — and the new curated `openai/gpt-live-1` entry (base GPT-Live tier, published $0.05/min) completes the GPT-Live pair. New curation-bridge helpers (`openaiLiveIdsNeedingCuration`, `isCuratedOpenAIAudioModel`) and an anti-drift test keep curated live engines on ids OpenAI actually serves.
- 0cf4ee3: mistral-vibe: default to Mistral Large 4 (`mistral-large-4-0`) and list the ids Vibe 3.1.3 really offers (Medium 3.5, GLM 5.3, GLM 5.3 Flash); Devstral and `local` are dropped. Catalog: Large 4 pricing synced, `mistral-large-latest` / `mistral-medium-latest` derive from the current models, Devstral rows marked legacy.
- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

## 0.15.3

### Patch Changes

- b24f77a: Sync generated catalog data from the pinned provider sources.
- 97f8867: Sync generated catalog data from the pinned provider sources.

## 0.15.2

### Patch Changes

- 5600477: Sync generated catalog data from the pinned provider sources.

## 0.15.1

### Patch Changes

- 1c3c800: Sync generated catalog data from the pinned provider sources.

## 0.15.0

### Minor Changes

- 7f8bf00: Add media price syncing: an OpenRouter image/video generator that records per-token output prices from committed snapshots, a Replicate model-page parser plus sync script covering the hand-written Replicate price table and the Replicate image/video models used by the catalog, and route-keyed `OPENROUTER_*_PRICING` / `REPLICATE_*_PRICING` maps exported from `@agentproto/model-catalog`. `image:replicate` now reads the scraped map and keeps the hand-written table only as a marked fallback. `run-all.mjs` names outputs and changelog sections per modality (`### image:replicate`) while keeping the LLM paths unchanged. Replicate pages that bill several distinct tier prices (per resolution or duration) are no longer collapsed to their first tier: they are left out of the scraped map and `image:replicate` uses its hand-written fallback. `fetchedAt` is now stamped per route/model from an order-independent hash, and `run-all.mjs` logs both the image and video outputs of `sync-replicate.mjs`.

### Patch Changes

- 2d5f4b9: Sync generated catalog data from the pinned provider sources.
- 1b66f60: Sync generated catalog data from the pinned provider sources.
- 1b66f60: Sync generated catalog data from the pinned provider sources (LLM pricing/routes, image, voice). Data-only refresh; no hand-written source logic changed.

## 0.14.1

### Patch Changes

- 18584b5: Sync generated catalog data from the pinned provider sources.
- 18584b5: Sync generated catalog data from the pinned provider sources (gpt-6.1-terra additions across OpenAI/Requesty/Azure, new HuggingFace routes, refreshed pricing/route snapshots).

## 0.14.0

### Minor Changes

- 8d53429: Add model lists with selectors, ordering and composition. A seeded `zero-cost` list (catalog price 0/0) replaces the free-model predicates, and the runtime enforces one generic `modelPolicy` (`allow`/`block` over list ids, set on `agent_start`) at spawn, `setModel`, restart and rotation instead of any free-versus-paid rule. Also, `getEnrichment` now tags zero-priced LLMs `price:zero` on both the explicit and inferred paths. The runtime gains a `~/.agentproto/model-lists.json` store plus `model_list_save`, `model_list_list`, `model_list_delete` and `model_list_resolve` MCP tools.
- 8d53429: Add model lists with selectors, ordering and composition. The new `zero-cost` list (seed: catalog price 0/0) replaces every free-model predicate in the runtime, and `getEnrichment` now tags zero-priced LLMs `price:zero` on both the explicit and inferred paths. The runtime gains a `~/.agentproto/model-lists.json` store plus `model_list_save`, `model_list_list`, `model_list_delete` and `model_list_resolve` MCP tools. `@agentproto/model-intel` reuses an internal `isZeroPriced` helper for the same rule.

### Patch Changes

- d3ce829: Sync generated catalog data from the pinned provider sources.
- d3ce829: Sync generated catalog data from the pinned provider sources: refreshed catalog-sync snapshots/ledgers and regenerated model-catalog pricing, routing and context-window data, plus the dated CATALOG-CHANGELOG entry for 2026-10-26.

## 0.13.2

### Patch Changes

- 9bf6d95: Sync generated catalog data from the pinned provider sources.
- e613028: Add MiniMax-M3.1-Flash pricing; keep first-party MiniMax rows (cache-write included) when a retired model leaves MiniMax's pricing page, or when the page is unreachable, instead of re-pricing them from OpenRouter.
- e613028: Add MiniMax-M3.1-Flash pricing and keep committed first-party MiniMax rows (including their cache-write multipliers) when a retired model leaves MiniMax's pricing page instead of re-pricing it from OpenRouter. Updates the MiniMax pricing fixtures/tests to cover the new page shape.
- 9bf6d95: Sync generated catalog data from the pinned provider sources (LLM route and pricing refreshes, image/voice snapshot updates) and record the resulting catalog changelog entries.

## 0.13.1

### Patch Changes

- bec9df2: Sync generated catalog data from the pinned provider sources.

## 0.13.0

### Minor Changes

- a6f7c8b: chore(adapters): default Anthropic model is claude-sonnet-5-5
- a6f7c8b: Introduce `DEFAULT_ANTHROPIC_MODEL` (`claude-sonnet-5-5`) in `@agentproto/model-catalog` as the single source of truth for the platform-wide Anthropic default, and repoint the jcode, mastracode, mastracode-inprocess, opencode, and pi adapter manifests' `models.default` (and, where present, the default menu entry) at it. `adapter-mastracode-inprocess` additionally declares its new `@agentproto/model-catalog` workspace dependency.

### Patch Changes

- 7ed9762: Sync generated catalog data from the pinned provider sources.
- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.

## 0.12.7

### Patch Changes

- 28a2949: Sync generated catalog data from the pinned provider sources.

## 0.12.6

### Patch Changes

- 989828b: Sync generated catalog data from the pinned provider sources.

## 0.12.5

### Patch Changes

- 7609bc1: Sync generated catalog data from the pinned provider sources.

## 0.12.4

### Patch Changes

- 0c2ea34: Sync generated catalog data from the pinned provider sources.

## 0.12.3

### Patch Changes

- 5c1b40d: OpenCode Go/Zen route tables now drop models that models.dev flags `status: "deprecated"`. The endpoint no longer serves them (opencode's client hides them and a request answers "model not found"), but they stayed in the catalog and in profile allow-lists. The snapshot projection now keeps `status`, so regeneration stays deterministic.
- 120cbbc: Sync generated catalog data from the pinned provider sources.

## 0.12.2

### Patch Changes

- 66a2708: Sync generated catalog data from the pinned provider sources.

## 0.12.1

### Patch Changes

- e927cb2: Docs: document tunnel private-by-default and revoke, knowledge supersede/explain, pricing tiers, and compaction checkpoint/compactRequiresOperator.

## 0.12.0

### Minor Changes

- 3e46f5a: Prompt-length pricing tiers. `LLMPricing` gains an optional `tiers: [{ aboveInputTokens, inputPer1M, outputPer1M, cacheReadMultiplier?, cacheWriteMultiplier? }]`, and the new `selectPricingTier(pricing, promptTokens)` flattens a row to the rates for a given prompt length. `calculateLLMCreditCost` (and so `calculateCost` and `getCacheStats`) bills the whole request at the tier its prompt falls in, counting cache-read and cache-write input toward that length. Claude Haiku 5.5 is $0.10/$0.50 up to 100k prompt tokens and $0.50/$2.50 over it, so long prompts were priced 5x too low before this. The `llm:openrouter` generator and `scripts/catalog-sync/sync-anthropic.mjs` emit tiers from OpenRouter's `pricing.overrides` (`min_prompt_tokens` entries only; time-of-day discounts are ignored). Runtime session cost picks the tier from the latest request's `contextUsed`.

### Patch Changes

- 796e0f3: Sync generated catalog data from the pinned provider sources.
- a5050a6: Native Google and xAI pricing now carries prompt-length tiers. `sync-google.mjs` emits `tiers` from OpenRouter's `min_prompt_tokens` overrides, so Gemini Pro prompts over 200k tokens bill at the higher rate. `sync-xai.mjs` turns xAI's native long-context prices into `tiers` and its cached-input price into `cacheReadMultiplier`. Both were captured before but never billed, so xAI cache hits were charged at the full input rate. The row conversion lives in the new `src/sources/xai-pricing.mjs`.

  `sync-xai.mjs` now falls back to the committed `snapshots/llm-xai.json` when `XAI_API_KEY` is missing or the xAI API call fails, the same way `sync-anthropic.mjs` does. The xAI key has been answering 403 (out of credits), which failed the native sync every week and froze xAI pricing. The regenerated `xai-pricing.generated.ts` and `google-pricing.generated.ts` are included: same prices in the billed shape, plus `grok-4.7` from the pinned snapshot.

- 7c06811: Anthropic and Kimi prices now come from the vendor's own pricing page, not OpenRouter. `sync-anthropic.mjs` reads `platform.claude.com/docs/en/about-claude/pricing.md` and `sync-moonshot.mjs` reads `platform.kimi.ai/docs/pricing/chat.md`. Neither needs an API key. OpenRouter stays as the per-row fallback for ids the page doesn't list, and as the whole-file fallback if the page can't be used. OpenRouter's `moonshotai/*` price is the rate of whichever host it routes to: on 2026-10-08 it had kimi-k3 at $0.62 / $12.30 against Moonshot's $3.00 / $15.00. Every row now records `priceSource` (`"anthropic"`, `"moonshot"` or `"openrouter"`). `sync-moonshot.mjs` takes its id list from the committed `llm-moonshot.json` snapshot when there is no key, which adds `kimi-k2.7-code-highspeed`. The parsers are `src/sources/anthropic-pricing-page.mjs` and `src/sources/kimi-pricing-page.mjs`. The regenerated Anthropic and Moonshot pricing files are included.

  MiniMax gets the same treatment. `sync-minimax.mjs` reads `platform.minimax.io/docs/guides/pricing-paygo.md` for prices, cache-write prices and the MiniMax-M3 >512k tier, plus model ids. It skips the opt-in Priority tab and bills the sale price where the page also shows a struck list price. This adds MiniMax-M3 and the `-highspeed` variants, and corrects MiniMax-M2.7 ($0.21 / $0.84 → $0.30 / $1.20) and M2.5. M2-her isn't on the page, so it stays on OpenRouter. Mistral is unchanged: its OpenRouter prices match Mistral's own page on every row we carry.

## 0.11.4

### Patch Changes

- 5f4f30d: Sync generated catalog data from the pinned provider sources.

## 0.11.3

### Patch Changes

- d2df24b: Sync generated catalog data from the pinned provider sources.

## 0.11.2

### Patch Changes

- d4ac86e: Sync generated catalog data from the pinned provider sources.
- d000369: Sync generated catalog data from the pinned provider sources.
- d4ac86e: Sync generated catalog data from the pinned provider sources: refreshed pricing (moonshot kimi-k2.6, minimax M2.7, deepseek/openrouter rows), removed delisted models (zai-org GLM-4.5/4.6-FP8/5.1-FP8, several opencode-go routes, baseten provider rows), and updated catalog-sync snapshot fixtures. Also replaces retired-id test pins (opencode-go `minimax-m2.5`/`omen-alpha`) with structural bounds in the claude-code, claude-sdk, and runtime model suites.

## 0.11.1

### Patch Changes

- fa1bfdd: Sync kimi-k2.7-code pricing to OpenRouter's live numbers
- 68ffab8: Stop pinning drift-prone generated pricing data in catalog tests
- b297612: Sync generated catalog data from the pinned provider sources

## 0.11.0

### Minor Changes

- 0179144: OpenAI catalog now syncs from OpenAI's own sources: ids from `GET /v1/models` (authed via `OPENAI_API_KEY`, falling back to OpenRouter ids without a key) and prices from OpenAI's published pricing Markdown (`platform.openai.com/docs/pricing.md`), parsed by column name and sanity-checked, with OpenRouter as the per-row fallback. New exports `OPENAI_MODELS_SOURCE` and `OPENAI_PRICING_SOURCE` (with `OPENAI_LLM_SOURCE` kept as a back-compat alias); `LLMPricing` gains optional `priceSource`/`idSource` provenance fields, and a new generated `OPENAI_GENERATED_UNPRICED_IDS` list keeps OpenAI-listed but unpriced ids as known members of `LlmModelId`.
- 65777ee: Keep the reported context window sticky: a cost-bearing usage_update's size is authoritative and no longer downgraded by later inferred frames (claude-agent-acp guesses 200k for 1M models until its first result). The daemon seeds the window from the model catalog at spawn, carries the adapter's `_claude/model` and `sizeInferred` on usage_update events, records `reportedSize` when it corrects a size, and treats a trailing `[1m]` lane hint (`claude-opus-5-5[1m]`) as an explicit window choice — not part of model identity for pricing/alias lookups.

### Patch Changes

- ab7970c: Sync native OpenAI pricing table and codex model menu to GPT-6; automate native-vendor catalog sync

## 0.10.3

### Patch Changes

- c5b9e2b: Sync generated catalog data from the pinned provider sources.

## 0.10.2

### Patch Changes

- 2aadecc: Sync generated catalog data from the pinned provider sources.
- cbb8743: Sync generated catalog data from the pinned provider sources

## 0.10.1

### Patch Changes

- 5aad102: Sync generated catalog data from the pinned provider sources.
- e3054e1: Sync generated catalog data from the pinned provider sources.

## 0.10.0

### Minor Changes

- ea6757f: Add OpenCode's two hosted endpoints as first-class billing providers: `opencode-go` (OpenCode Go, the flat subscription, 36 models) and `opencode` (OpenCode Zen, pay-as-you-go, 102 models). Two new catalog-sync generators (`llm:opencode-go`, `llm:opencode-zen`) source both from models.dev and emit `OPENCODE_GO_ROUTES` / `OPENCODE_ZEN_ROUTES`, each with a pruned per-provider snapshot rather than the 4.6 MB whole-ecosystem payload. Prices are used verbatim (models.dev already publishes USD per 1M tokens); zero-priced `-free` variants are kept, and cache multipliers are omitted where the base input price is 0.

  Route tables are keyed `<provider>/<bare-id>` (`opencode-go/glm-5.3`) — opencode's own config spelling, and the same string the runtime derives the billing endpoint from — so `resolveLlmModelRoute` resolves the OpenCode branch ahead of the direct-vendor branch. Neither table is spread into `LLM_PRICING_CATALOG`, so a bare `claude-sonnet-5` keeps meaning direct Anthropic rather than Zen pricing.

  Two Anthropic gateway presets (`opencode-go`, `opencode`) put each endpoint's Anthropic-surface models behind claude-code / claude-sdk — Zen's subset is the whole Claude family. Preset ids deliberately match the catalog route ids, since `resolveAuthSpec` resolves a spawn's base URL by route id. The opencode adapter now offers both endpoints in full in its generated model menu.

  Fixes two spillovers found along the way: `serviceableModelRoutes` no longer reports a spurious direct-vendor route for a self-routed id (`opencode/claude-sonnet-4-6` had picked up `anthropic` via `resolvePricing`'s substring fallback, loosening the money-safety guard and mis-routing the Configuration Lab), and `injectProviderKeysIntoEnv` now visits providers in sorted order so two providers sharing one env name (both OpenCode endpoints read `OPENCODE_API_KEY`) resolve deterministically instead of by `providers.json` write order.

### Patch Changes

- 9c31c86: Sync generated catalog data from the pinned provider sources.
- 4ade388: Sync generated catalog data from the pinned provider sources.
- f89414a: Sync generated catalog data from the pinned provider sources.
- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- 9c31c86: Sync generated catalog data and provider snapshots from pinned sources (huggingface/openrouter route updates, refreshed snapshots).

## 0.9.4

### Patch Changes

- bb3342f: Sync generated catalog data from the pinned provider sources.

## 0.9.3

### Patch Changes

- b70149b: Sync generated catalog data from the pinned provider sources.
- 2f37e7b: Bump third-party dependency versions (weekly deps update)

## 0.9.2

### Patch Changes

- 692d659: Sync generated catalog data from the pinned provider sources.
- 6bfb633: Fix HuggingFace provider environment variable from `HUGGINGFACE_API_KEY` to `HF_TOKEN` to align with ecosystem conventions and resolve credential resolution failures in model-derived routing through opencode.

## 0.9.1

### Patch Changes

- 139c198: Sync generated catalog data from the pinned provider sources.

## 0.9.0

### Minor Changes

- 001a2a0: Refactor model catalog to derive existence from live-synced sources, not hand-typed pricing rows.

  **Model existence inversion**: `LlmModelId` union now derives from `CONTEXT_WINDOWS` + `OPENROUTER_ROUTES` keys, with pricing overlaid on top. Hand-written pricing is now bounded to the `PRICING_OVERRIDES` map (rare edge cases only).

  **Native model lists**: Both Anthropic adapters now use `listNativeModelIds("anthropic")` with an empty denylist, eliminating the hand-maintained list. Google native ids extracted to `google-native-model-ids.mjs` for reuse across sync scripts.

  **Sync scripts**: Added generators for Anthropic, xAI, Google, OpenAI, MiniMax. Fallback strategy: Anthropic uses `CONTEXT_WINDOWS` when API key unavailable.

  **Pricing optionality**: `ResolvedModel.pricing?: LLMPricing` signals "known but unpriced" models. Consumers updated (enrichment, registry, cost dispatcher).

  **Data quality**: Generated prices replace stale hand-typed entries. No pricing regressions; Anthropic, Mistral, Moonshot, Groq all carry live sync-derived values or documented placeholders.

### Patch Changes

- 4b924c9: Sync generated catalog data from the pinned provider sources.
- 008a483: Sync generated catalog data from the pinned provider sources.
- 3496977: Sync generated catalog data from the pinned provider sources.
- 008a483: Extended llm:context-windows generator to sync Mistral context windows from api.mistral.ai/v1/models; added pinned snapshot and regenerated context-windows export with 56 new Mistral models.
- f0c51a7: Weekly dependency bump: update 9 minor/patch dependencies to latest versions.
  - @anthropic-ai/claude-agent-sdk 0.3.241 → 0.3.251
  - @ast-grep/napi 0.45.2 → 0.45.3
  - @earendil-works/pi-tui 0.84.2 → 0.84.4
  - @tanstack/react-query 5.102.2 → 5.102.8
  - @testing-library/react 16.3.2 → 16.3.3
  - e2b 2.45.0 → 2.46.1
  - tsx 4.23.12 → 4.23.13
  - turbo 2.10.11 → 2.10.12
  - zod 4.4.3 → 4.5.4

  No code changes; pnpm-lock.yaml updated to reflect new dependency versions.

- 5dcc733: Fix missing bare Anthropic model IDs in context-windows generator. Some Anthropic model generations age out of the live /v1/models listing into dated-only IDs (e.g., `claude-opus-4-5-20251101`), but the bare "latest" spelling (e.g., `claude-opus-4-5`) remains a valid, callable back-compat ID. The pricing generator already derives these bare IDs from their dated siblings, but the context-windows generator was missing this logic, which dropped them from listNativeModelIds and every adapter's native model menu. Now derived identically to pricing.

## 0.8.5

### Patch Changes

- 95f7b5e: Sync generated catalog data from the pinned provider sources.
- e826a4a: Sync generated catalog data from the pinned provider sources.
- 1fd4a15: Make live OpenRouter pricing resilient to testing via snapshots instead of hardcoded assertions. Prices are re-synced weekly by catalog-sync, so snapshot diffs show legitimate changes as reviewable without breaking CI. Also fixes changeset naming collision in sync script that broke #1040/#1063.

## 0.8.4

### Patch Changes

- 7b28edf: Refresh the Mistral model catalog from the live /v1/models list (adds the
  medium tier, codestral, devstral, ministral, magistral; drops retired ids)
  and declare a model list on the mistral-vibe generic-ACP spec so its launch
  picker offers real models instead of only "custom".
- e8d39e8: Add catalog sync scripts for Mistral and Moonshot: ids from each provider's
  live /v1/models (with OpenRouter fallback for Moonshot), pricing from
  OpenRouter's public API, emitted as generated files spread beneath the
  hand-maintained entries so curated pricing always overrides.

## 0.8.3

### Patch Changes

- 415044d: Sync generated catalog data from the pinned provider sources.

## 0.8.2

### Patch Changes

- 2b58616: Sync generated catalog data from the pinned provider sources.
- 6e1fcf3: Remove tilde-prefixed OpenRouter aliases and use non-throwing route resolution in widening

## 0.8.1

### Patch Changes

- 4b6bbe6: Documentation sync: update version to 0.11.1-alpha and document new spawn policies (dedupe/attach), judge gate structured verdicts, implicit session deduplication, and worktree async provisioning.

## 0.8.0

### Minor Changes

- 980276e: Router-aware LLM model enumeration for Requesty and HuggingFace.

  Introduces `listRouterLlmRoutes` to systematically enumerate all models a router serves, and enhances `getModelsByProvider` to fold these router tables into provider queries while deduplicating against OpenRouter's existing bare-id surface. Requesty and HuggingFace models now enumerate from their generated route tables as `vendor/product@router` ids. Claude SDK adapter adds Requesty model curation to its allowed list.

### Patch Changes

- c825a12: Sync generated catalog data from the pinned provider sources.

  catalog-sync and runtime are named because their `src/__tests__` assertions
  had to follow the refreshed data (context-window entry count, gpt-5.6 tier
  repricing), and the coverage check counts anything under `src/` as
  publish-affecting.

## 0.7.0

### Minor Changes

- 358af0e: Fix first-party models incorrectly marked ineligible on vendor routes due to router pricing-key collisions. Introduce `resolvePricingExact` to avoid substring-matching false positives (e.g., `google/gemini-2.5-flash-image` → `gemini-2.5-flash`). Restore vendor route for `anthropic/claude-sonnet-5` and `anthropic/claude-fable-5` on direct Anthropic auth.
- ec5f64f: Fix model ID routing for Anthropic-native adapters: reduce direct-anthropic refs (e.g., `anthropic/claude-sonnet-4-5`) to bare product IDs that the native Anthropic wire expects, while preserving vendor/product for gateway-routed models and non-Anthropic adapters.
- 1ea7682: Refresh provider-sourced model catalogs (OpenRouter, Requesty, HuggingFace, Moonshot, xAI) from live provider data: adds newly available models (e.g. claude-opus-5 and variants, gemini-3.5/3.6 entries) and updates pricing for existing entries. Data-only refresh via the existing catalog-sync generators; no adapter or routing logic changed.
- 42f1217: Fix routing and credential injection for gateway-routed adapters (D1-D5)
  - D1: Base URL injection gate — skip gateway baseUrl for derived-from-model adapters (hermes); fail loud when adapter can neither accept baseUrl nor derive its route
  - D2: Wire model form — generalized stripFixedNativeVendor for fixed-provider adapters (codex/openai, codex/gpt-5 not openai/gpt-5)
  - D3: Model-derived provider precedence — adapter-declared modelProviders wins over global catalog routing (pi bills kimi via moonshot, not openrouter)
  - D4: Gateway credential injection — resolveAuthSpec honors adapter-declared gatewayAuth.setEnv instead of preset keyEnv (claude-sdk reads ANTHROPIC_AUTH_TOKEN, not OPENROUTER_API_KEY)
  - D5: LLM endpoint adoption — status report never contradicts (running:false, healthy:true); adopt external healthy endpoints as owner:external with probed model list

  New exports: LlmEndpointStatusReport, stripFixedNativeVendor, routeSelection in AgentAdapterResolver.

### Patch Changes

- f1484a4: Add `stripRouteSuffix()` utility to strip catalog @route suffix before passing model IDs to upstream providers, and fix llm-endpoint keyEnv from LLM_ENDPOINT_API_KEY to LLM_ENDPOINT_ACCESS_TOKENS.
- 0f10338: Add built-in custom route for local llm-endpoint Anthropic-compatible proxy. The runtime now registers the llm-endpoint route at daemon boot, allowing curated model references (e.g., moonshot/kimi-k2.7-code@llm-endpoint) to transparently route through the local proxy. Configuration is derived from the gateway preset to ensure single source of truth.

## 0.6.0

### Minor Changes

- 9e30ad2: Refresh Moonshot/OpenRouter snapshots, add Kimi K3 + K2.7 Code pricing

## 0.5.0

### Minor Changes

- 719771e: Inject provider-key env aliases (google → GOOGLE_API_KEY) at serve boot
- 9c2cec0: Add the Requesty LLM pricing catalog: a `catalog-sync` generator over
  `https://router.requesty.ai/v1/models` emitting `REQUESTY_ROUTES` (553 routes
  from a 563-model pinned snapshot), and a `requesty` branch in
  `resolveLlmModelRoute` so `<vendor>/<product>@requesty` prices independently of
  the direct vendor route — `sference/thinkingcap-qwen3.6-27b@requesty` → $0.4/$3
  in, bare `openai/gpt-4.1` still → the direct OpenAI price.

  `REQUESTY_ROUTES` is intentionally not spread into `LLM_PRICING_CATALOG`; that
  map is the legacy bare-id path and a second router in it would repoint
  direct-vendor ids at router pricing. `requesty` joins `CatalogProviderSchema`
  and `PROVIDER_KEY_ENV`.

## 0.4.0

### Minor Changes

- b531fd1: Add llm:context-windows generator and resolveContextWindow to model-catalog

## 0.3.0

### Minor Changes

- 1bdc055: Add xAI provider support and session options passthrough (base-url/auth-token/options-json)
- afbf5c4: Register claude-opus-4-8, claude-sonnet-5, claude-fable-5 in pricing catalog; decouple runnable from pricing presence
- d425044: Add catalog-sourced billing-credential resolver for all adapters
- d924e95: Add route-identity subpath to model-catalog and refresh-workflow + OpenAI source to catalog-sync

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0

## 0.2.0

### Minor Changes

- 7a310ff: Add model-catalog package, provider-key store, and `agentproto models` command
- fd03e5c: Add live-on-setup voice overlay and fix OpenRouter cache field names
