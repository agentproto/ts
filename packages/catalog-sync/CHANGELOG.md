# @agentproto/catalog-sync

## 0.14.0

### Minor Changes

- 478dd51: Two ways to read a per-host price audit without re-measuring it:

  - `audit-endpoints --report <saved.json>` renders a report a previous run saved
    instead of fetching again. A scheduled job can now take one live pass over the
    routes and still print both the machine report and the human one, and the two
    cannot disagree about what was measured.
  - `audit-outcome <saved.json> <exit-code>` prints what the run **proved**:
    `clean`, `breach`, `incomplete` or `did-not-run`. The exit code alone is not
    evidence — a crash, a missing build or an unreadable report leaves a non-zero
    status too — so the verdict is read from the report on disk, and a status that
    contradicts it is reported as "did not run" rather than as moved prices.

- 5e9749b: `catalog-sync audit-endpoints` answers the question publishing a price panel
  raises: is what we shipped still what the router charges?

  - Compares each route's committed per-host rows against the live public panel,
    host by host keyed on the routing tag, and flags a move past a factor (2x by
    default) OR a relative change (20 %), plus a host that published no price and
    bills one now.
  - Ages the panels it compares, from the ledger they are stamped in — the same
    `endpointsAsOf` dates the catalog surfaces print — and reports the routes past
    `--max-age-days`. A panel with no date is reported as unknown, never as fresh.
    Per-host ledgers from another sync are not read here: their dates stay visible
    through `endpointsAsOf`, and ageing panels this command never compares would
    mix scopes.
  - Never mistakes a check it could not make for a clean one: a 200 with no
    readable host, a route with no published priced host, a half-read panel and a
    missing age ledger are each named in the report (and in `--json`), with the
    row counts that make the blind spot visible.
  - Exits 1 when a price moved or a panel went stale, 2 when the run was
    incomplete, 0 when everything it could check is clean — a scheduled job can
    tell "we are fine" from "we could not tell". `--json` for machines.
  - Ships the `ledger` directory with the package: the age half reads it at
    runtime, so a published copy can age panels instead of finding nothing.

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
- Updated dependencies [76a6214]
- Updated dependencies [9e39c3f]
- Updated dependencies [0af3623]
- Updated dependencies [4119b17]
- Updated dependencies [ad8f80d]
- Updated dependencies [415e1d1]
- Updated dependencies [95c5305]
  - @agentproto/model-catalog@0.23.0

## 0.13.2

### Patch Changes

- ca53b80: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [ca53b80]
  - @agentproto/model-catalog@0.22.2

## 0.13.1

### Patch Changes

- 79f2be7: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [79f2be7]
  - @agentproto/model-catalog@0.22.1

## 0.13.0

### Minor Changes

- 47e0dfa: Add `gpt-image-2.6-sunburst` (OpenAI GPT Image 2.6 Sunburst, served by OpenRouter) to the image catalog. It accepts up to 16 reference images and is not agent-visible, so it is only used when chosen explicitly; default image lists and routing are unchanged. Its per-image `baseCost` is a reference value; real billing is per token.

  The `referenceImages.fieldName` union (in `ImageModelDefinition`, `ImageReferenceImagesSchema` and the catalog-sync image generator) now also accepts `"input_references"`, the request field OpenRouter uses for reference images.

### Patch Changes

- 63da4cd: Sync generated catalog data from the pinned provider sources.
- d49e43b: Map variable OpenRouter pricing to an explicit `variablePricing` flag: expose cache/reasoning metadata when supplied, treat 0/0 placeholders on variable-priced routes as unpriced (not free) in pricing, diffing, snapshots, usage and billing fallback paths, and label them as "variable pricing" in CLI and UI renderers.
- a5387e7: Remove the Gemini CLI harness (`gemini`, and the generic `gemini-cli` ACP entry), deprecated in favour of `antigravity`. Starting, restarting, resuming, scheduling or installing either slug now fails with a message that names `antigravity`; nothing is switched silently, and sessions recorded on `gemini` still list and read. Also gone: importing, discovering and re-logging in to a Gemini CLI login, and `corpus distill --engine gemini`. Gemini models, the `google` provider key and the Gemini voice and batch clients are unchanged. `antigravity` signs in with a Google account and takes no API key, so no first-party harness bills the `google` key by default any more.

  `@agentproto/corpus-cli` takes a minor: it is still 0.x, where a minor carries breaking changes.

- Updated dependencies [47e0dfa]
- Updated dependencies [63da4cd]
- Updated dependencies [d49e43b]
  - @agentproto/model-catalog@0.22.0

## 0.12.0

### Minor Changes

- 92c7ad7: Add per-provider OpenRouter endpoint pricing metadata, including cache multipliers, quantization and availability, while keeping existing route-level pricing fields unchanged.

### Patch Changes

- 14fd16d: Sync generated catalog data from the pinned provider sources.
- c037e3e: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [14fd16d]
- Updated dependencies [c037e3e]
- Updated dependencies [92c7ad7]
  - @agentproto/model-catalog@0.21.0

## 0.11.3

### Patch Changes

- 13bf660: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [13bf660]
- Updated dependencies [4697000]
  - @agentproto/model-catalog@0.20.0

## 0.11.2

### Patch Changes

- 1f81d2d: Sync generated catalog data from the pinned provider sources.
- 1de6db6: Pass Anthropic and Mistral credentials to the catalog snapshot refresh, show the failing catalog tests in the sync PR (the excerpt was empty on coloured output), ignore timestamp-only churn in generated files, and stop a test from pinning a Requesty route the vendor retired.
- Updated dependencies [1f81d2d]
- Updated dependencies [1de6db6]
  - @agentproto/model-catalog@0.19.1

## 0.11.1

### Patch Changes

- 47e0e0f: Add a Mistral quota reader: `quota status` now reports the monthly coding-agent and API budgets (`vibe-month`, `api-month`) of Mistral API-key profiles from the billing budget endpoint, with the amount used, the cap, the currency and the reset date. Refresh the Mistral model list and prices: add the models now served (including `mistral-large-4-0`, `zai-glm-5-4`, `zai-glm-5-3-flash`, `deepseek-v4-1-flash-1017` and the Voxtral transcribe and text-to-speech 3 models) and drop the ids Mistral no longer lists. Mistral prices now come from the public La Plateforme price list (OpenRouter only for ids it does not carry), every alias is priced as the model it bills as, and the models served under the Vibe budget carry `subscriptionIncluded: ["mistral-vibe"]`. The retired Devstral placeholder rows are gone. The `mistral-vibe` harness now declares the models Vibe's own catalog offers (read by catalog-sync from `/v1/model-catalog?surface=vibe-code`, with their list price and cost relative to Mistral Large 4) instead of a hand-written list. A bare model id the catalog does not know yet is now accepted by a profile's allow-list when the requested route is the profile's own endpoint, so a model newer than the running build no longer needs a vendor prefix.
- Updated dependencies [47e0e0f]
- Updated dependencies [f14cc9f]
  - @agentproto/model-catalog@0.19.0

## 0.11.0

### Minor Changes

- f2a780e: Bill 1-hour prompt-cache writes at their own rate. `LLMPricing` (and its tiers) gain `cacheWrite1hMultiplier`; `LLMUsageBreakdown` / `CostUsage` gain `cacheCreation1hInputTokens`, counted apart from `cacheCreationInputTokens` (5-minute writes); a new `llmProviderCost(row, usage)` prices any route row, and a route without a 1-hour rate bills 1-hour writes at its 5-minute rate. The Requesty and OpenRouter route tables now carry the 5-minute and 1-hour write multipliers from their public model lists, and the Anthropic page parser reads the "1h cache writes" column. Also adds `OPENCODE_ENDPOINT_URLS`, the single place for the OpenCode Zen / Go base URLs, pinned against the source's published `api`.

### Patch Changes

- ec159f9: Regenerate the native Anthropic price table from the public pricing page (keyless): every row now carries `cacheWrite1hMultiplier`, so 1-hour cache writes on native Claude routes are no longer billed at the 5-minute rate. Correct the Requesty generator comments: its `/v1/models` endpoint is public.
- b5c61ba: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [ec159f9]
- Updated dependencies [b5c61ba]
- Updated dependencies [f2a780e]
  - @agentproto/model-catalog@0.18.0

## 0.10.9

### Patch Changes

- f6d0d13: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [f6d0d13]
  - @agentproto/model-catalog@0.17.6

## 0.10.8

### Patch Changes

- d0dd0df: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [d0dd0df]
  - @agentproto/model-catalog@0.17.5

## 0.10.7

### Patch Changes

- af78dae: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [af78dae]
  - @agentproto/model-catalog@0.17.4

## 0.10.6

### Patch Changes

- a9c5361: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [a9c5361]
  - @agentproto/model-catalog@0.17.3

## 0.10.5

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/model-catalog@0.17.2

## 0.10.4

### Patch Changes

- 7b7be14: Sync generated catalog data from the pinned provider sources.
- 7b7be14: Add an optional `sanitize` hook to `CatalogSource`, applied to the parsed response before a snapshot is written and again when a snapshot is read. The ElevenLabs source uses it to keep only `premade` voices, so account-specific cloned and library voices never land in the committed snapshot.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [7b7be14]
- Updated dependencies [d4fc593]
  - @agentproto/model-catalog@0.17.1

## 0.10.3

### Patch Changes

- Updated dependencies [4b307d0]
- Updated dependencies [42ab0c0]
  - @agentproto/model-catalog@0.17.0

## 0.10.2

### Patch Changes

- 537e9ef: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [537e9ef]
  - @agentproto/model-catalog@0.16.2

## 0.10.1

### Patch Changes

- b84d691: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [b84d691]
  - @agentproto/model-catalog@0.16.1

## 0.10.0

### Minor Changes

- 8fe3dd3: Add the `audio:openai-live` generator: OpenAI live/realtime audio ids now auto-sync from the pinned `/v1/models` snapshot (weekly catalog-sync workflow) into `OPENAI_LIVE_MODELS`, like the LLM halves. Capabilities + pricing stay curated in `AUDIO_MODEL_CATALOG` — each synced id carries `needsCuration` until a curated entry claims it — and the new curated `openai/gpt-live-1` entry (base GPT-Live tier, published $0.05/min) completes the GPT-Live pair. New curation-bridge helpers (`openaiLiveIdsNeedingCuration`, `isCuratedOpenAIAudioModel`) and an anti-drift test keep curated live engines on ids OpenAI actually serves.

### Patch Changes

- ed6759b: Add the newest OpenAI and Google models: GPT-Live 1.1, Realtime 2.1, transcribe/translate models, Gemini 3.8 Live and TTS, Gemini 3.8/3.6 Flash, 3.5 Flash Lite and the Gemini 4 family.
- 9c1faeb: Sync generated catalog data from the pinned provider sources.
- 98a217c: Price the models the `copilot-cli` harness runs from GitHub Copilot's own price list, synced automatically like the other vendors. New `scripts/catalog-sync/sync-copilot.mjs` (picked up by the weekly `run-all.mjs`) reads `data/tables/copilot/models-and-pricing.yml` and the promo footnotes of `models-and-pricing.md` in github/docs and writes `copilot-pricing.generated.ts`: `mai-code-2`, `mai-code-2-flash`, `mai-code-1.1-flash` and the dotted ids (`claude-sonnet-5.5`, `claude-haiku-5.5`, ...) that no native vendor sync spells that way. Native generators still win on any id they also price. Rows carry `priceSource: "github-copilot"`, cache-read/write ratios and prompt-length tiers. New optional `LLMPricing.promo` (`until` + `then`) and `effectivePricing()`: a dated promo (MAI Code 2: $0.50/$2.50 until 2027-05-17, $1/$5 from that day) resolves to its standard price on its own, in `resolvePricing*` and `agentproto models`. If the source is unreachable or its layout changes, the sync keeps the committed file and exits 2 with the reason.

  `agentproto models`: a model with no price now prints `price n/a: <reason>` (and `priceNote` in `--json`) instead of a blank; `copilot-cli` models are `runnable` when the adapter is ready (its own login), not "unavailable" for lack of a provider key.

- 5b792bc: Covers the packages the PR's own changesets (`remove-private-names.md`, `voice-kit-turn-settings.md`) miss. Private product and repository names were scrubbed from comments, docs, changelogs, fixtures and tests in these packages; no runtime behavior changes (changelog/docs/test-only edits, plus the catalog-sync ledger key noted in the review).
- Updated dependencies [ed6759b]
- Updated dependencies [9c1faeb]
- Updated dependencies [98a217c]
- Updated dependencies [fdb4d55]
- Updated dependencies [8fe3dd3]
- Updated dependencies [0cf4ee3]
- Updated dependencies [5b792bc]
  - @agentproto/model-catalog@0.16.0

## 0.9.3

### Patch Changes

- b24f77a: Sync generated catalog data from the pinned provider sources.
- 97f8867: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [b24f77a]
- Updated dependencies [97f8867]
  - @agentproto/model-catalog@0.15.3

## 0.9.2

### Patch Changes

- 5600477: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [5600477]
  - @agentproto/model-catalog@0.15.2

## 0.9.1

### Patch Changes

- 1c3c800: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [1c3c800]
  - @agentproto/model-catalog@0.15.1

## 0.9.0

### Minor Changes

- 7f8bf00: Add media price syncing: an OpenRouter image/video generator that records per-token output prices from committed snapshots, a Replicate model-page parser plus sync script covering the hand-written Replicate price table and the Replicate image/video models used by the catalog, and route-keyed `OPENROUTER_*_PRICING` / `REPLICATE_*_PRICING` maps exported from `@agentproto/model-catalog`. `image:replicate` now reads the scraped map and keeps the hand-written table only as a marked fallback. `run-all.mjs` names outputs and changelog sections per modality (`### image:replicate`) while keeping the LLM paths unchanged. Replicate pages that bill several distinct tier prices (per resolution or duration) are no longer collapsed to their first tier: they are left out of the scraped map and `image:replicate` uses its hand-written fallback. `fetchedAt` is now stamped per route/model from an order-independent hash, and `run-all.mjs` logs both the image and video outputs of `sync-replicate.mjs`.

### Patch Changes

- 2d5f4b9: Sync generated catalog data from the pinned provider sources.
- 1b66f60: Sync generated catalog data from the pinned provider sources.
- 1b66f60: Sync generated catalog data from the pinned provider sources (LLM pricing/routes, image, voice). Data-only refresh; no hand-written source logic changed.
- Updated dependencies [2d5f4b9]
- Updated dependencies [1b66f60]
- Updated dependencies [7f8bf00]
- Updated dependencies [1b66f60]
  - @agentproto/model-catalog@0.15.0

## 0.8.12

### Patch Changes

- 18584b5: Sync generated catalog data from the pinned provider sources.
- 18584b5: Sync generated catalog data from the pinned provider sources (gpt-6.1-terra additions across OpenAI/Requesty/Azure, new HuggingFace routes, refreshed pricing/route snapshots).
- Updated dependencies [18584b5]
- Updated dependencies [18584b5]
  - @agentproto/model-catalog@0.14.1

## 0.8.11

### Patch Changes

- d3ce829: Sync generated catalog data from the pinned provider sources.
- d3ce829: Sync generated catalog data from the pinned provider sources: refreshed catalog-sync snapshots/ledgers and regenerated model-catalog pricing, routing and context-window data, plus the dated CATALOG-CHANGELOG entry for 2026-10-26.
- Updated dependencies [d3ce829]
- Updated dependencies [8d53429]
- Updated dependencies [8d53429]
- Updated dependencies [d3ce829]
  - @agentproto/model-catalog@0.14.0

## 0.8.10

### Patch Changes

- d863977: Fall back to models.dev first-party pricing before OpenRouter rates
- 9bf6d95: Sync generated catalog data from the pinned provider sources.
- e613028: Add MiniMax-M3.1-Flash pricing; keep first-party MiniMax rows (cache-write included) when a retired model leaves MiniMax's pricing page, or when the page is unreachable, instead of re-pricing them from OpenRouter.
- e613028: Add MiniMax-M3.1-Flash pricing and keep committed first-party MiniMax rows (including their cache-write multipliers) when a retired model leaves MiniMax's pricing page instead of re-pricing it from OpenRouter. Updates the MiniMax pricing fixtures/tests to cover the new page shape.
- 9bf6d95: Sync generated catalog data from the pinned provider sources (LLM route and pricing refreshes, image/voice snapshot updates) and record the resulting catalog changelog entries.
- d863977: Fall back to models.dev's first-party Moonshot rates when the vendor pricing page is unparseable, and keep already-committed first-party prices instead of re-pricing them from OpenRouter.
- Updated dependencies [9bf6d95]
- Updated dependencies [e613028]
- Updated dependencies [e613028]
- Updated dependencies [9bf6d95]
  - @agentproto/model-catalog@0.13.2

## 0.8.9

### Patch Changes

- bec9df2: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [bec9df2]
  - @agentproto/model-catalog@0.13.1

## 0.8.8

### Patch Changes

- 7ed9762: Sync generated catalog data from the pinned provider sources.
- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [a6f7c8b]
- Updated dependencies [7ed9762]
- Updated dependencies [a6f7c8b]
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/model-catalog@0.13.0

## 0.8.7

### Patch Changes

- 28a2949: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [28a2949]
  - @agentproto/model-catalog@0.12.7

## 0.8.6

### Patch Changes

- 989828b: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [989828b]
  - @agentproto/model-catalog@0.12.6

## 0.8.5

### Patch Changes

- 7609bc1: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [7609bc1]
  - @agentproto/model-catalog@0.12.5

## 0.8.4

### Patch Changes

- 0c2ea34: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [0c2ea34]
  - @agentproto/model-catalog@0.12.4

## 0.8.3

### Patch Changes

- 5c1b40d: OpenCode Go/Zen route tables now drop models that models.dev flags `status: "deprecated"`. The endpoint no longer serves them (opencode's client hides them and a request answers "model not found"), but they stayed in the catalog and in profile allow-lists. The snapshot projection now keeps `status`, so regeneration stays deterministic.
- 120cbbc: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [5c1b40d]
- Updated dependencies [120cbbc]
  - @agentproto/model-catalog@0.12.3

## 0.8.2

### Patch Changes

- 66a2708: Sync generated catalog data from the pinned provider sources.
- Updated dependencies [66a2708]
  - @agentproto/model-catalog@0.12.2

## 0.8.1

### Patch Changes

- dbf571c: Documentation updates: tunnel privacy/revoke docs, OpenRouter pricing tiers, and knowledge provider supersede/explain.
- e927cb2: Docs: document tunnel private-by-default and revoke, knowledge supersede/explain, pricing tiers, and compaction checkpoint/compactRequiresOperator.
- Updated dependencies [e927cb2]
  - @agentproto/model-catalog@0.12.1

## 0.8.0

### Minor Changes

- 3e46f5a: Prompt-length pricing tiers. `LLMPricing` gains an optional `tiers: [{ aboveInputTokens, inputPer1M, outputPer1M, cacheReadMultiplier?, cacheWriteMultiplier? }]`, and the new `selectPricingTier(pricing, promptTokens)` flattens a row to the rates for a given prompt length. `calculateLLMCreditCost` (and so `calculateCost` and `getCacheStats`) bills the whole request at the tier its prompt falls in, counting cache-read and cache-write input toward that length. Claude Haiku 5.5 is $0.10/$0.50 up to 100k prompt tokens and $0.50/$2.50 over it, so long prompts were priced 5x too low before this. The `llm:openrouter` generator and `scripts/catalog-sync/sync-anthropic.mjs` emit tiers from OpenRouter's `pricing.overrides` (`min_prompt_tokens` entries only; time-of-day discounts are ignored). Runtime session cost picks the tier from the latest request's `contextUsed`.
- 7c06811: Anthropic and Kimi prices now come from the vendor's own pricing page, not OpenRouter. `sync-anthropic.mjs` reads `platform.claude.com/docs/en/about-claude/pricing.md` and `sync-moonshot.mjs` reads `platform.kimi.ai/docs/pricing/chat.md`. Neither needs an API key. OpenRouter stays as the per-row fallback for ids the page doesn't list, and as the whole-file fallback if the page can't be used. OpenRouter's `moonshotai/*` price is the rate of whichever host it routes to: on 2026-10-08 it had kimi-k3 at $0.62 / $12.30 against Moonshot's $3.00 / $15.00. Every row now records `priceSource` (`"anthropic"`, `"moonshot"` or `"openrouter"`). `sync-moonshot.mjs` takes its id list from the committed `llm-moonshot.json` snapshot when there is no key, which adds `kimi-k2.7-code-highspeed`. The parsers are `src/sources/anthropic-pricing-page.mjs` and `src/sources/kimi-pricing-page.mjs`. The regenerated Anthropic and Moonshot pricing files are included.

  MiniMax gets the same treatment. `sync-minimax.mjs` reads `platform.minimax.io/docs/guides/pricing-paygo.md` for prices, cache-write prices and the MiniMax-M3 >512k tier, plus model ids. It skips the opt-in Priority tab and bills the sale price where the page also shows a struck list price. This adds MiniMax-M3 and the `-highspeed` variants, and corrects MiniMax-M2.7 ($0.21 / $0.84 → $0.30 / $1.20) and M2.5. M2-her isn't on the page, so it stays on OpenRouter. Mistral is unchanged: its OpenRouter prices match Mistral's own page on every row we carry.

### Patch Changes

- a5050a6: Native Google and xAI pricing now carries prompt-length tiers. `sync-google.mjs` emits `tiers` from OpenRouter's `min_prompt_tokens` overrides, so Gemini Pro prompts over 200k tokens bill at the higher rate. `sync-xai.mjs` turns xAI's native long-context prices into `tiers` and its cached-input price into `cacheReadMultiplier`. Both were captured before but never billed, so xAI cache hits were charged at the full input rate. The row conversion lives in the new `src/sources/xai-pricing.mjs`.

  `sync-xai.mjs` now falls back to the committed `snapshots/llm-xai.json` when `XAI_API_KEY` is missing or the xAI API call fails, the same way `sync-anthropic.mjs` does. The xAI key has been answering 403 (out of credits), which failed the native sync every week and froze xAI pricing. The regenerated `xai-pricing.generated.ts` and `google-pricing.generated.ts` are included: same prices in the billed shape, plus `grok-4.7` from the pinned snapshot.

- Updated dependencies [796e0f3]
- Updated dependencies [a5050a6]
- Updated dependencies [3e46f5a]
- Updated dependencies [7c06811]
  - @agentproto/model-catalog@0.12.0

## 0.7.4

### Patch Changes

- Updated dependencies [5f4f30d]
  - @agentproto/model-catalog@0.11.4

## 0.7.3

### Patch Changes

- Updated dependencies [d2df24b]
  - @agentproto/model-catalog@0.11.3

## 0.7.2

### Patch Changes

- d4ac86e: Sync generated catalog data from the pinned provider sources: refreshed pricing (moonshot kimi-k2.6, minimax M2.7, deepseek/openrouter rows), removed delisted models (zai-org GLM-4.5/4.6-FP8/5.1-FP8, several opencode-go routes, baseten provider rows), and updated catalog-sync snapshot fixtures. Also replaces retired-id test pins (opencode-go `minimax-m2.5`/`omen-alpha`) with structural bounds in the claude-code, claude-sdk, and runtime model suites.
- Updated dependencies [d4ac86e]
- Updated dependencies [d000369]
- Updated dependencies [d4ac86e]
  - @agentproto/model-catalog@0.11.2

## 0.7.1

### Patch Changes

- Updated dependencies [fa1bfdd]
- Updated dependencies [68ffab8]
- Updated dependencies [b297612]
  - @agentproto/model-catalog@0.11.1

## 0.7.0

### Minor Changes

- 0179144: OpenAI catalog now syncs from OpenAI's own sources: ids from `GET /v1/models` (authed via `OPENAI_API_KEY`, falling back to OpenRouter ids without a key) and prices from OpenAI's published pricing Markdown (`platform.openai.com/docs/pricing.md`), parsed by column name and sanity-checked, with OpenRouter as the per-row fallback. New exports `OPENAI_MODELS_SOURCE` and `OPENAI_PRICING_SOURCE` (with `OPENAI_LLM_SOURCE` kept as a back-compat alias); `LLMPricing` gains optional `priceSource`/`idSource` provenance fields, and a new generated `OPENAI_GENERATED_UNPRICED_IDS` list keeps OpenAI-listed but unpriced ids as known members of `LlmModelId`.

### Patch Changes

- Updated dependencies [ab7970c]
- Updated dependencies [0179144]
- Updated dependencies [65777ee]
  - @agentproto/model-catalog@0.11.0

## 0.6.3

### Patch Changes

- Updated dependencies [c5b9e2b]
  - @agentproto/model-catalog@0.10.3

## 0.6.2

### Patch Changes

- 5897ca6: Fix a failing live fetch during `catalog-sync generate --refresh` crashing the whole multi-provider run: a non-ok response now degrades to the committed snapshot (with a stderr note), mirroring the existing missing-env behavior; it still throws when no committed snapshot exists.
- 2aadecc: Sync generated ledger and snapshot data from the pinned provider sources.
- cbb8743: Sync generated catalog data from the pinned provider sources
- Updated dependencies [2aadecc]
- Updated dependencies [cbb8743]
  - @agentproto/model-catalog@0.10.2

## 0.6.1

### Patch Changes

- 7071f7b: image:replicate generator now accepts both DRF-paginated (`results`) and hand-authored snapshot (`models`) shapes via zod validation; restore @types/vscode engines-floor pin (1.90.0).
- f30c959: Tolerate `description: null` from the live Replicate API in the image:replicate generator, coercing it to an empty string instead of failing validation. Also test-only updates in provider-kit mocks and a type-cast adjustment in the mastra adapter.
- b87072b: Filter the image:replicate generator to curated models only; fail fast on roster/API-shape drift. Tests are now shape-independent (in-memory payloads instead of fixture round-trips).
- Updated dependencies [5aad102]
- Updated dependencies [e3054e1]
  - @agentproto/model-catalog@0.10.1

## 0.6.0

### Minor Changes

- ea6757f: Add OpenCode's two hosted endpoints as first-class billing providers: `opencode-go` (OpenCode Go, the flat subscription, 36 models) and `opencode` (OpenCode Zen, pay-as-you-go, 102 models). Two new catalog-sync generators (`llm:opencode-go`, `llm:opencode-zen`) source both from models.dev and emit `OPENCODE_GO_ROUTES` / `OPENCODE_ZEN_ROUTES`, each with a pruned per-provider snapshot rather than the 4.6 MB whole-ecosystem payload. Prices are used verbatim (models.dev already publishes USD per 1M tokens); zero-priced `-free` variants are kept, and cache multipliers are omitted where the base input price is 0.

  Route tables are keyed `<provider>/<bare-id>` (`opencode-go/glm-5.3`) — opencode's own config spelling, and the same string the runtime derives the billing endpoint from — so `resolveLlmModelRoute` resolves the OpenCode branch ahead of the direct-vendor branch. Neither table is spread into `LLM_PRICING_CATALOG`, so a bare `claude-sonnet-5` keeps meaning direct Anthropic rather than Zen pricing.

  Two Anthropic gateway presets (`opencode-go`, `opencode`) put each endpoint's Anthropic-surface models behind claude-code / claude-sdk — Zen's subset is the whole Claude family. Preset ids deliberately match the catalog route ids, since `resolveAuthSpec` resolves a spawn's base URL by route id. The opencode adapter now offers both endpoints in full in its generated model menu.

  Fixes two spillovers found along the way: `serviceableModelRoutes` no longer reports a spurious direct-vendor route for a self-routed id (`opencode/claude-sonnet-4-6` had picked up `anthropic` via `resolvePricing`'s substring fallback, loosening the money-safety guard and mis-routing the Configuration Lab), and `injectProviderKeysIntoEnv` now visits providers in sorted order so two providers sharing one env name (both OpenCode endpoints read `OPENCODE_API_KEY`) resolve deterministically instead of by `providers.json` write order.

### Patch Changes

- f89414a: Sync ledger and snapshot data from the pinned provider sources (OpenRouter, HuggingFace, Moonshot, ElevenLabs).
- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- 9c31c86: Sync generated catalog data and provider snapshots from pinned sources (huggingface/openrouter route updates, refreshed snapshots).
- 4ade388: Refresh ledger and provider snapshots from pinned sources (opencode-go/zen, openrouter sync). Relax exact roster pins in the claude-code curated-models, claude-sdk gateway-modes, and opencode endpoint-menu tests to membership/bounds checks so catalog-synced roster growth doesn't redden the weekly sync.
- Updated dependencies [9c31c86]
- Updated dependencies [4ade388]
- Updated dependencies [f89414a]
- Updated dependencies [ea6757f]
- Updated dependencies [c27f0b8]
- Updated dependencies [9c31c86]
  - @agentproto/model-catalog@0.10.0

## 0.5.13

### Patch Changes

- Updated dependencies [bb3342f]
  - @agentproto/model-catalog@0.9.4

## 0.5.12

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [b70149b]
- Updated dependencies [2f37e7b]
  - @agentproto/model-catalog@0.9.3

## 0.5.11

### Patch Changes

- Updated dependencies [692d659]
- Updated dependencies [6bfb633]
  - @agentproto/model-catalog@0.9.2

## 0.5.10

### Patch Changes

- 139c198: Update model provider snapshots from pinned external sources (2026-09-01 sync).
- Updated dependencies [139c198]
  - @agentproto/model-catalog@0.9.1

## 0.5.9

### Patch Changes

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

- 4b924c9: Fixes to context-windows generator: test assertion changed to floor (preventing automation failures on normal sync drift), and derived bare Anthropic model IDs from dated siblings (same fix pattern as pricing generator, addresses regression from pricing refactoring).
- 001a2a0: Refactor model catalog to derive existence from live-synced sources, not hand-typed pricing rows.

  **Model existence inversion**: `LlmModelId` union now derives from `CONTEXT_WINDOWS` + `OPENROUTER_ROUTES` keys, with pricing overlaid on top. Hand-written pricing is now bounded to the `PRICING_OVERRIDES` map (rare edge cases only).

  **Native model lists**: Both Anthropic adapters now use `listNativeModelIds("anthropic")` with an empty denylist, eliminating the hand-maintained list. Google native ids extracted to `google-native-model-ids.mjs` for reuse across sync scripts.

  **Sync scripts**: Added generators for Anthropic, xAI, Google, OpenAI, MiniMax. Fallback strategy: Anthropic uses `CONTEXT_WINDOWS` when API key unavailable.

  **Pricing optionality**: `ResolvedModel.pricing?: LLMPricing` signals "known but unpriced" models. Consumers updated (enrichment, registry, cost dispatcher).

  **Data quality**: Generated prices replace stale hand-typed entries. No pricing regressions; Anthropic, Mistral, Moonshot, Groq all carry live sync-derived values or documented placeholders.

- 5dcf711: Test: Replace exact entry count assertion with floor check to prevent blocking automated catalog sync PRs when providers add or remove models. Maintains defensive check against silent data loss while tolerating normal single-digit drift.
- 5dcc733: Fix missing bare Anthropic model IDs in context-windows generator. Some Anthropic model generations age out of the live /v1/models listing into dated-only IDs (e.g., `claude-opus-4-5-20251101`), but the bare "latest" spelling (e.g., `claude-opus-4-5`) remains a valid, callable back-compat ID. The pricing generator already derives these bare IDs from their dated siblings, but the context-windows generator was missing this logic, which dropped them from listNativeModelIds and every adapter's native model menu. Now derived identically to pricing.
- Updated dependencies [4b924c9]
- Updated dependencies [008a483]
- Updated dependencies [3496977]
- Updated dependencies [008a483]
- Updated dependencies [f0c51a7]
- Updated dependencies [001a2a0]
- Updated dependencies [5dcc733]
  - @agentproto/model-catalog@0.9.0

## 0.5.8

### Patch Changes

- Updated dependencies [95f7b5e]
- Updated dependencies [e826a4a]
- Updated dependencies [1fd4a15]
  - @agentproto/model-catalog@0.8.5

## 0.5.7

### Patch Changes

- Updated dependencies [7b28edf]
- Updated dependencies [e8d39e8]
  - @agentproto/model-catalog@0.8.4

## 0.5.6

### Patch Changes

- Updated dependencies [415044d]
  - @agentproto/model-catalog@0.8.3

## 0.5.5

### Patch Changes

- 6e1fcf3: Remove tilde-prefixed OpenRouter aliases and use non-throwing route resolution in widening
- Updated dependencies [2b58616]
- Updated dependencies [6e1fcf3]
  - @agentproto/model-catalog@0.8.2

## 0.5.4

### Patch Changes

- Updated dependencies [4b6bbe6]
  - @agentproto/model-catalog@0.8.1

## 0.5.3

### Patch Changes

- c825a12: Sync generated catalog data from the pinned provider sources.

  catalog-sync and runtime are named because their `src/__tests__` assertions
  had to follow the refreshed data (context-window entry count, gpt-5.6 tier
  repricing), and the coverage check counts anything under `src/` as
  publish-affecting.

- Updated dependencies [c825a12]
- Updated dependencies [980276e]
  - @agentproto/model-catalog@0.8.0

## 0.5.2

### Patch Changes

- 3088e23: catalog-sync: skip the Replicate image source's live refresh when `REPLICATE_API_TOKEN` is absent. The source now declares the token as an `env:REPLICATE_API_TOKEN` header, routing it through the runner's existing missing-env gate so it reuses the committed snapshot (like the authed LLM sources) instead of fetching unauthenticated, hitting 401, and crashing the whole `catalog-sync generate --refresh`.
- 1ea7682: Refresh provider-sourced model catalogs (OpenRouter, Requesty, HuggingFace, Moonshot, xAI) from live provider data: adds newly available models (e.g. claude-opus-5 and variants, gemini-3.5/3.6 entries) and updates pricing for existing entries. Data-only refresh via the existing catalog-sync generators; no adapter or routing logic changed.
- Updated dependencies [358af0e]
- Updated dependencies [f1484a4]
- Updated dependencies [0f10338]
- Updated dependencies [ec5f64f]
- Updated dependencies [1ea7682]
- Updated dependencies [42f1217]
  - @agentproto/model-catalog@0.7.0

## 0.5.1

### Patch Changes

- 9e30ad2: Refresh Moonshot/OpenRouter snapshots, add Kimi K3 + K2.7 Code pricing
- 5c99163: Sync docs (README/manifests) with already-shipped requesty preset, catalog-sync, and permissions watch
- Updated dependencies [9e30ad2]
  - @agentproto/model-catalog@0.6.0

## 0.5.0

### Minor Changes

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

### Patch Changes

- f392877: Sync docs with latest release features (interrupt, conversation_read, WORKTREE column, llm:context-windows, duration flags)
- Updated dependencies [719771e]
- Updated dependencies [9c2cec0]
  - @agentproto/model-catalog@0.5.0

## 0.4.0

### Minor Changes

- b531fd1: Add llm:context-windows generator and resolveContextWindow to model-catalog

### Patch Changes

- Updated dependencies [b531fd1]
  - @agentproto/model-catalog@0.4.0

## 0.3.0

### Minor Changes

- d924e95: Add route-identity subpath to model-catalog and refresh-workflow + OpenAI source to catalog-sync

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [1bdc055]
- Updated dependencies [afbf5c4]
- Updated dependencies [7b53b8c]
- Updated dependencies [d425044]
- Updated dependencies [d924e95]
  - @agentproto/model-catalog@0.3.0

## 0.2.0

### Minor Changes

- 7a310ff: New package: build-time model-catalog generators. `catalog-sync generate
[--refresh] [--check]` produces `*.generated.ts` catalog data from pinned
  provider snapshots (LLM via openrouter/models.dev; voice via
  elevenlabs/minimax; image via replicate). Catalog data becomes generated +
  reviewable, not hand-committed.

### Patch Changes

- fd03e5c: Add live-on-setup voice overlay and fix OpenRouter cache field names
- Updated dependencies [7a310ff]
- Updated dependencies [fd03e5c]
  - @agentproto/model-catalog@0.2.0
