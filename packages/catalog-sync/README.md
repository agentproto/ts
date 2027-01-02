# @agentproto/catalog-sync

Build-time generator framework for [`@agentproto/model-catalog`](../model-catalog).
Catalog data (prices, model lists) is **generated** from pinned provider
sources, not hand-committed — every `*.generated.ts` is reproducible from a
committed snapshot, and CI catches drift via `--check`.

## Contract

```ts
// src/types.ts — FROZEN
interface CatalogSource { id: string; url: string }
interface GeneratorContext {
  fetchSource(src: CatalogSource): Promise<unknown>  // snapshot-first; refresh fetches + writes
  refresh: boolean
}
type GeneratedFiles = Record<string, string>  // repo-relative path → TS source text
interface CatalogGenerator {
  name: string                 // "llm:openrouter"
  modality: "llm" | "image" | "video" | "audio" | "voice"
  sources: CatalogSource[]
  generate(ctx: GeneratorContext): Promise<GeneratedFiles>
}
function defineGenerator(g: CatalogGenerator): CatalogGenerator
```

A sibling agent builds provider generators against this surface. Adding new
generators is the extension path; editing `types.ts` is not.

## Flow

```
provider API ──(generate --refresh)──▶ snapshots/<id>.json   ← committed, deterministic
                                              │
                            generate (offline) ▼
                                          *.generated.ts   ← drop-in for model-catalog
```

- **Offline by default.** `generate` reads `snapshots/<id>.json`. Tests and CI
  never hit the network.
- **Network only behind `--refresh`**, which fetches each source's pinned URL
  and writes the snapshot for the next offline run.

## CLI

```
pnpm --filter @agentproto/catalog-sync generate          # write changed files
pnpm --filter @agentproto/catalog-sync generate --check  # diff vs committed; exit 1 on drift (CI)
pnpm --filter @agentproto/catalog-sync generate --refresh  # re-fetch pinned sources
```

## `addedAt` convention

Some generators (currently `llm:openrouter` and `llm:requesty` — the two
producing `LLMPricing` entries) stamp an `addedAt?: string` field (ISO
`YYYY-MM-DD`) on each catalog entry: the date that model id was first seen
by a sync run.

- **Backfill rule.** When the provider source itself carries a creation
  timestamp for the id (OpenRouter's and Requesty's `/v1/models` both carry
  a Unix-seconds `created` field), a brand-new id is backfilled with that
  date, converted to `YYYY-MM-DD`. When the source has no such field, the
  id is stamped with the sync run's own date instead.
- **Never-mutated invariant.** Once an id has an `addedAt` stamp, it is
  never overwritten by a later run — not even if the source's own `created`
  value for that id later resolves to something different. A model id
  disappearing and later reappearing keeps its ORIGINAL stamp rather than
  looking newly added.
- **Mechanism: a per-generator ledger file**, committed at
  `packages/catalog-sync/ledger/<generator-id>.json` (e.g.
  `ledger/llm-openrouter.json`) — a flat `{ "model/id": "YYYY-MM-DD", ... }`
  map, sorted keys, deterministic serialization. Each generator reads its
  own ledger directly off disk (a plain `node:fs` read — `GeneratorContext`
  intentionally has no general repo-read capability; the ledger is a
  generator-internal concern, not part of the frozen `types.ts` contract),
  merges in the current run's ids via `computeAddedAtLedger` (see
  `src/added-at.ts`), and returns the updated ledger as a second entry in
  its `GeneratedFiles` — so `runner.ts`'s existing diff/write logic (and
  `--check`'s drift detection) covers the ledger file for free, same as any
  other generated file.
- Ledger entries are **never dropped**, even for ids no longer present in a
  run — the ledger records "first ever seen", not "currently present".

See `src/added-at.ts` for the implementation and `src/generators/llm-openrouter.ts` /
`src/generators/llm-requesty.ts` for how a generator wires it in.

## `CATALOG-CHANGELOG.md`

`packages/model-catalog/CATALOG-CHANGELOG.md` is a human-readable "what
models changed" log — NOT the changesets-driven `CHANGELOG.md` next to it
(that one is package-version history, one entry per publish). It answers
"what did catalog-sync add or remove, and when" by reading top to bottom.

- **Written automatically** by `runGenerators` (`src/runner.ts`), not by
  hand. After collecting every generator's output, the runner diffs each
  changed `*.generated.ts` file's top-level id keys (before vs after —
  see `src/changelog.ts`'s `extractRecordIds` / `diffModelIds`) and, when at
  least one generator actually added or removed a model id, appends one
  dated section:

  ```
  ## 2026-08-31

  ### llm:requesty
  - Added: alibaba/qwen3.8-flash, alibaba/qwen3.8-max, ...
  - Removed: anthropic/claude-opus-4-1, ...
  ```

- **Sections are appended at the END of the file (newest last)** — a plain,
  non-destructive `+=`. This is a deliberate choice over "newest first";
  it means the writer never has to parse and re-emit prior history, only
  concatenate.
- **A run with no id-level drift emits nothing** — no empty section, no
  touched file, no diff. Pricing-only changes (a model's price moved but no
  id was added/removed) are NOT logged here; they're visible in the
  generated file's own git history.
- addedAt ledger files (`ledger/*.json`) are deliberately excluded from this
  diff — they never lose an id (see above), so they carry no "removed"
  signal, and every "added" id they'd report is already covered by the
  owning generator's own `*.generated.ts` diff.

## Generators

### `llm:openrouter`

Sources: `https://openrouter.ai/api/v1/models` (pinned snapshot:
`snapshots/llm-openrouter.json`) and the public per-model
`https://openrouter.ai/api/v1/models/{id}/endpoints` route (pinned snapshot:
`snapshots/llm-openrouter-endpoints.json`, a sorted map of model id → hosting
providers). Emits
`packages/model-catalog/src/llm/openrouter-routes.generated.ts` — a drop-in
`OPENROUTER_ROUTES: Record<string, LLMPricing>` plus the derived
`OPENROUTER_PROVIDERS` list.

- Per-token USD prices → `inputPer1M` / `outputPer1M` (USD per 1M tokens).
- `input_cache_read` / `input_cache_write` / `input_cache_write_1h` (when
  present) → `cacheReadMultiplier` / `cacheWriteMultiplier` /
  `cacheWrite1hMultiplier` (each ratio vs the route's own base input).
  The flat route fields stay unchanged for existing consumers.
- Each route also gets an optional `endpoints` array from the per-model
  `/endpoints` route, one row per hosting provider: `providerName`, optional
  routing `tag`, `inputPer1M` / `outputPer1M`, the same cache multipliers
  relative to that endpoint's own input, `quantization`, `available` (status
  0) and the raw `status`. This is additive metadata: the flat route-level
  fields above still drive existing cost calculations.
- `endpointsAsOf` (ISO date) accompanies those rows: the date they were last
  observed to CHANGE, stamped per route through the `fetched-at` ledger
  (`ledger/llm-openrouter-endpoints.json`; see
  `packages/catalog-sync/src/fetched-at.mjs`). A refresh that reads the same
  rates keeps the committed date, so the value tells a consumer how old a
  panel really is instead of echoing the last sync run. Absent means "date
  unknown", never "fresh".
- `--refresh` fetches the main list once through the pinned source, then each
  model's `/endpoints` route in a bounded worker pool (per-request timeout,
  retrying transient 429/5xx/network failures) and writes the refreshed
  endpoints snapshot alongside the generated file. 404s mean the model has no
  separate endpoint panel; failed per-model requests keep that model's
  previously committed rows (and warn) so a rate-limit or outage window cannot
  erase metadata, and never abort the sync. Offline runs read both committed
  snapshots only, and a missing/corrupt endpoints snapshot surfaces as an error
  like any other source. The endpoints snapshot is an auxiliary per-model
  fan-out exported as `OPENROUTER_ENDPOINTS_SOURCE`; it is intentionally not
  listed in `llmOpenRouterGenerator.sources` because its `{id}` URL template
  is not a literal fetchable source.
- `pricing.overrides` entries keyed solely on `min_prompt_tokens` → a `tiers`
  array (`{ aboveInputTokens, inputPer1M, outputPer1M, … }`) on the row, so
  long prompts bill at the higher rate. Time-of-day discounts are ignored.
- Unpriced routes (`openrouter/auto`) are skipped.
- `addedAt` (ISO date, first-seen, never mutated) is stamped per id via the
  `ledger/llm-openrouter.json` ledger — see "`addedAt` convention" above.

### `llm:requesty`

Source: `https://router.requesty.ai/v1/models` (pinned snapshot:
`snapshots/llm-requesty.json`). Emits
`packages/model-catalog/src/llm/requesty-routes.generated.ts` — a drop-in
`REQUESTY_ROUTES: Record<string, LLMPricing>` plus the derived
`REQUESTY_PROVIDERS` list.

- Per-token USD prices (JSON numbers) → `inputPer1M` / `outputPer1M`.
- `cached_price` is emitted as `cacheReadMultiplier` only when the source also
  marks `supports_caching: true`; Requesty has no cache-write price, so
  `cacheWriteMultiplier` is never emitted.
- Live refresh requires `REQUESTY_API_KEY` to be set; without it the generator
  reuses the committed snapshot.
- `addedAt` (ISO date, first-seen, never mutated) is stamped per id via the
  `ledger/llm-requesty.json` ledger — see "`addedAt` convention" above.
- **No per-hosting-provider rates.** Requesty's public `GET /v1/models`
  publishes ONE price per route and names no hosting provider for it: the
  payload has no `providers[]` (its per-model keys are `input_price`,
  `output_price`, `caching_price`, `cached_price`, `context_window`,
  `max_output_tokens`, `quantization`, `data_retention*`,
  `data_used_for_training`, `geolocation`, …), and the per-model routes
  (`/v1/models/{id}`, `/v1/models/{id}/endpoints`, `/v1/endpoints`) answer 404
  — checked 2027-01-01 with no key. So this generator emits no `endpoints[]`
  rows, and nothing is inferred to fill the gap. What it does publish
  (`data_retention`, `data_used_for_training`, `geolocation`) is per ROUTE, not
  per host, and belongs to the data-policy registry rather than to prices.

### `llm:huggingface`

Source: `https://router.huggingface.co/v1/models` (pinned snapshot:
`snapshots/llm-huggingface.json`), public and keyless. Emits
`packages/model-catalog/src/llm/huggingface-routes.generated.ts` — one entry per
HF model, keyed by its case-sensitive wire id, each carrying the **live
inference providers** that serve it.

- `providers[]` is Hugging Face's own per-host panel: `provider` (the slug you
  pin with `:slug@huggingface`, e.g. `cerebras`), `providerName` (human name,
  e.g. `Cerebras`), `contextLength`, `inputPer1M` / `outputPer1M` (already USD
  per 1M tokens in the source), `cacheReadMultiplier` (the host's cache-read
  rate as a ratio of its own input), `quantization`, and the source's tool /
  structured-output flags. Only `status === "live"` hosts are kept, so a row
  present here is available by construction.
- The route-level price `route-identity` resolves for
  `<vendor>/<product>@huggingface` is the pinned host's rate when the ref
  carries `:slug`, else the cheapest live host's.
- `route-identity` also projects those rows onto `LLMPricing.endpoints[]`, so
  the catalog's per-host view (tool and CLI) answers for a Hugging Face route
  exactly as it does for an OpenRouter one. `tag` carries the pin (the slug),
  `providerName` the human name.
- `fetchedAt` (ISO date) is stamped per wire id through the `fetched-at` ledger
  (`ledger/llm-huggingface.json`), hashed over the rows themselves: it is the
  date those host prices last CHANGED, not the date of the sync run.
- A `--refresh` that fails (non-2xx) keeps the previously committed snapshot
  and warns, like every other pinned source — a router outage cannot erase the
  table. No key is required, so the missing-env fallback never applies here.

## Auditing the per-host panels (`audit-endpoints`)

`generate --refresh` makes the snapshot match the API again, which erases the
comparison a reviewer would want. `audit-endpoints` runs the other way round:

```
catalog-sync audit-endpoints [--json] [--limit N] [--ratio R]
                             [--percent P] [--max-age-days D]
                             [--report <saved.json>]
catalog-sync audit-outcome <saved.json> <exit-code>
```

- It fetches the LIVE per-host panels the generators read (public, keyless) and
  compares them against the COMMITTED snapshot, host by host, keyed on the
  routing `tag`.
- A move is flagged when it crosses a factor (`--ratio`, default 2×) OR a
  relative change (`--percent`, default 20 %) — the factor catches a doubled
  cheap rate, the percentage catches a small factor on an expensive one. A host
  that published no price and bills one now is always flagged.
- It also ages the panels it compares, from the ledger those panels are stamped
  in (the same dates the tools print as `endpointsAsOf`), and reports the routes
  older than `--max-age-days` (default 30). A panel with no date is reported as
  **unknown**, never as fresh. Per-host ledgers written by another sync are not
  read here: ageing a panel this command never compares would mix scopes and
  could fail the run for a price nobody looked at. Their dates stay visible
  through `endpointsAsOf` on the catalog surfaces.
- Exit 0 when everything it could check is clean, 1 when a price moved or a
  panel went stale, 2 when the check was **incomplete** — a bad flag, a route it
  could not read, or the ledger its own panels are stamped in could not be
  opened. A run that proved nothing never reports green.
- What it could not check is named, never skipped:
  - `unreachable` — the router did not answer;
  - `not checkable` — a 200 that carried no readable host (unexpected shape,
    empty list, rows without prices), or a route whose published panel has no
    priced host to compare against;
  - `partly checked` — the readable rows were compared and the unreadable ones
    counted, so a verdict never claims to cover hosts it never saw;
  - `age not verified` — the ledger the age check reads is absent, which is said
    out loud rather than contributing zero stale panels.
- The ledgers ship with the package (`files` includes `ledger`), because the age
  half of this command reads them at runtime; a checkout or install that lacks
  one says so instead of going quiet.

Run it BEFORE `generate --refresh`, or the snapshot it compares against is gone.

`--report <file>` renders a run that already happened, from the JSON it saved:
no network, and the text and the JSON cannot disagree about what was measured.
That is what a scheduled job uses to fetch once and still log both.

`audit-outcome <file> <exit-code>` prints `outcome=…` and `reasons=…` — what the
run PROVED, rather than what it exited with. A crash, a missing build or an
unreadable report leaves a non-zero status too, and calling that "a published
price moved" would send a reviewer after a number nobody measured. The four
outcomes are `clean`, `breach`, `incomplete` and `did-not-run`; the last one is
deliberately not a synonym for clean.

### `llm:context-windows`

Sources: Anthropic, Groq, xAI, and Moonshot models-list endpoints (pinned
snapshots: `snapshots/llm-anthropic.json`, `snapshots/llm-groq.json`,
`snapshots/llm-xai.json`, `snapshots/llm-moonshot.json`). Emits
`packages/model-catalog/src/llm/context-windows.generated.ts` — a drop-in
`CONTEXT_WINDOWS: Record<string, ContextWindowEntry>`.

- `contextWindow` maps to each provider's max-input/context-length field.
- `maxOutput` is captured when the source publishes one.
- This is **not pricing**; billing data still comes from `llm:openrouter` and
  hand-maintained pricing entries in `model-catalog`.
- OpenAI and ZAI/Zhipu are excluded because they don't publish a stable,
  machine-readable context-window list.
