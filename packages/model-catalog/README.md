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
| `…/data-policy` | `launchDataPolicyPreview`, `resolveDataPolicy` — where a request and its context go for one resolved ACCESS (route + account or key + tier), with retention, training and the public source of every fact |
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

## Data routes: where a request goes

`route-identity` answers who built a model and how we reach it. `…/data-policy`
answers the question a model picker has to show beside it: **for the access the
caller selected**, who receives the request and its context, how long it is
kept, whether it feeds training, and on which public source.

The unit is the access, not the model: the same model on a personal plan, on an
organisation plan, on a direct key and behind a router is four answers.

```ts
import { dataPolicyQuery, launchDataPolicyPreview } from "@agentproto/model-catalog/data-policy"

// What a launch resolved: a route, a credential mode, and the plan when known.
const preview = launchDataPolicyPreview(
  dataPolicyQuery({ model: "anthropic/claude-sonnet-5", route: "anthropic", authMode: "api-key" }),
)
// → { status: "resolved", entryId: "anthropic-direct", destinations: ["Anthropic"],
//     regions: [{ operator: "Anthropic", inference: ["global", "us"] }],
//     retention: { kind: "days", days: 30 }, training: { kind: "no", byDefault: "no" },
//     evidence: [{ url, section, readAt, status }], version, expiresAt, reviewDue: false }
```

The payload is facts, never sentences: the wording, its language and the
layout belong to the surface that renders it.

Three rules the registry and its validator enforce
(`validateDataPolicyRegistry`, run by the package's tests):

- **Every published fact cites a public source and a read date.** An evidence
  item names the fields it actually vouches for, and a stated fact no source
  covers fails the build.
- **What no source establishes stays `unknown`.** A blocked or partial page
  yields `unknown` with a reason, never the neighbouring product's terms — and
  a resolution with no entry returns `status: "unknown"` rather than the
  closest match.
- **Validity is bounded.** A stable entry may stay published 30 days, a free
  tier or a volatile agreement 7. Past `expiresAt` the entry still resolves,
  as `needs-verification`, so a new session says the fact must be re-read
  while an old trace keeps the version it recorded. `dueForReview()` lists
  what a daily pass has to pick up.

A loopback endpoint does not earn the on-device entry: `local` requires an
attested engine on this device, because a local proxy can forward the call
anywhere. `dataPolicyQuery()` looks such an endpoint up as a relay of unknown
provenance instead, keeps the more specific `local-inference-not-attested`
answer when the `local` route is selected without that attestation, and turns
a resolved `auth.mode` of `free` into `tier: "free"` so the free entries are
reachable — an explicit `tier` always wins. It also reads two facts off the
model id it is given, because an entry may be keyed on the host × model pair:
a `:pin` naming a host becomes `inferenceProvider`
(`meta-llama/Llama-3.1-8B:cerebras@huggingface`), and the `free` router variant
becomes `tier: "free"`. An explicit argument always wins over the id.

To add or refresh an entry: read the operator's own page, add or update the
source in `src/data-policy/sources.ts` with the day it was read, then the entry
in `src/data-policy/entries/`, and bump `DATA_POLICY_VERSION`.

### Hosts: the other axis

An entry describes an ACCESS. The hosting provider behind a router is a different
axis — chosen per call, published only as a machine-readable list, and moving
weekly. Two pieces cover it.

**Normalized regions.** A hop carries `inferenceRegions` and `storageRegions`
(the free-text `inferenceRegion` / `storageRegion` stay beside them as the
published wording). A region requirement is an **inclusion**: every published
code, processing and storage, must sit inside the permitted list. A host
published as `["eu", "us"]` is refused by `["eu"]` — it may still process in the
United States — and `global` is a code, not a wildcard. An unpublished
geography is `unknown`, which never satisfies a requirement.

**The zero-retention list.** `scripts/catalog-sync/sync-zdr.mjs` reads
OpenRouter's public, key-less `https://openrouter.ai/api/v1/endpoints/zdr` into
`src/data-policy/zdr.generated.ts`:

```ts
export const ZDR_FETCHED_AT = "2027-01-01"     // the list is trusted 7 days
export const ZDR_HOSTS: Record<string, string> // tag -> operator name
export const ZDR_MODELS: Record<string, Record<string, boolean>> // model -> tag -> safety_retention
```

The key is the endpoint **tag** — the same key `LLMPricing.endpoint.tag` uses, so
prices and data facts meet without a second vocabulary. A tag is not an operator:
it folds quantization, variant and region (`doubleword/fp8/us`,
`google-vertex/global`), which is why `operatorSlugOf` and `zdrTagsForOperator`
exist. `safety_retention` is per **(model, tag)**, not per tag, because the
source says so for `azure` and `google-vertex/global`; a listed endpoint that may
copy safety traffic is refused by a zero-retention requirement. Absence from the
list is `unknown`, never a duration, and past `ZDR_MAX_AGE_DAYS` the whole layer
answers `unknown` again. The script runs by hand or from the scheduled catalog
sync (this directory is discovered by glob); the committed file is the only thing
the package reads, so tests stay offline.

### Judging a host

```ts
import { evaluateHosts, zdrHostsForModel } from "@agentproto/model-catalog/data-policy"

const evaluation = evaluateHosts({
  model: "deepseek/deepseek-v4.1-flash-1017",
  hosts: [{ operator: "modelrun" }, { operator: "baidu" }],
  requirement: { maxRetentionDays: 0, regions: ["eu"], training: "deny" },
  entry: openrouterEntry,
})
// evaluation.admitted            → ["modelrun"]
// evaluation.refusedByReason     → { retention_unknown: 1, … }
// evaluation.hosts[i].unmet      → why, per host, field by field
// evaluation.hosts[i].retention  → { kind: "zero", source: { url, readAt } }
```

A host's retention is read in this order: a fresh zero-retention row for that
endpoint (the most specific fact anyone publishes), then the entry's own
retention when the entry is about that host (pinned to it, or a single-operator
access), then `unknown`. A row that exists but carries safety retention is not
overridden by the entry — that endpoint has a documented extra copy, and the
entry's standard terms would understate it.

`satisfiesRequirement(facts, requirement)` is the single-value form. Only the
fields a requirement names are judged: a caller that asks nothing about training
gets `training: unknown` on the host rather than a refusal, and prints it as
such with its source and date. A router's own setting is reported apart, as
`accessTraining` — it says nothing about the host the router picks. Reasons stay
honest about which of the two happened: a record kept until deletion is
`retention_above_cap` (it is kept now, whatever tail is published), while a
geography that was cited but never normalized into codes is `region_unknown`,
never `region_not_permitted`.

### Merging two levels

A policy arrives in layers — a key, a route, the call itself. `mergeDataRequirement`
takes the finer level and the coarser one and returns the requirement both name:

| field | rule |
| --- | --- |
| `maxRetentionDays` | the shorter duration; `0` is a duration, not an absent value |
| `training` | `deny` as soon as one level says so |
| `regions` | the intersection: a host must be inside both lists |
| `zdr` | demanded as soon as one level demands it |

A level that demands nothing leaves the other untouched, and the result is
`undefined` when neither demands anything.

Neither level is taken on trust, because types do not survive a boundary — these
values arrive from JSON and from other languages. A retention that is not a
non-negative integer, a region code outside the vocabulary, a `training` value
other than `deny`, and a field this module does not know are all refused with an
error naming the field, rather than merged into a requirement that would admit a
host nobody allowed. A misspelled field is the case that matters most: dropping
it quietly would leave a rule nobody enforces.

Region codes are read whatever their case (`EU` and `eu` are one region) and
leave in the registry's spelling. The same rule holds where a requirement is
judged and not only where it is merged — `satisfiesRequirement` reads a
mixed-case list the same way, so a requirement spelled `EU` still admits a host
published as `eu`. `canonicalRegionCodes` and `normalizeRegionCode` are exported
for a caller that compares or forwards codes itself.

A malformed shape is a problem like any other: `regions: null`, a bare string, a
list of numbers, a level that is not an object — an array included, since
`typeof []` is `"object"` and an array has no keys of its own to check. Each is
reported by `validateDataRequirement` and refused by `assertDataRequirement`,
never thrown out of the validator as a `TypeError`.

Two levels that share nothing on a field are a CONTRADICTION, not a missing
value. Two disjoint region lists merge to an empty list, which refuses every
host — never to `undefined`, which would admit them all. That contradiction is
why `evaluateHosts` judges a merged requirement as it stands, while
`validateDataRequirement` still refuses one a human wrote empty: the way to
demand nothing is to omit the field.

```ts
import { mergeDataRequirement } from "@agentproto/model-catalog/data-policy"

const requirement = mergeDataRequirement(
  { regions: ["eu"], training: "deny" }, // the key
  { regions: ["eu", "us"] }              // the call
)
// requirement → { regions: ["eu"], training: "deny" }
```

## License

MIT
