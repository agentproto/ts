import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { z } from "zod"

import {
  defineGenerator,
  type CatalogSource,
  type GeneratedFiles,
  type GeneratorContext,
} from "../types.js"
import {
  computeAddedAtLedger,
  isoDateFromUnixSeconds,
  ledgerRelPath,
  readLedger,
  serializeLedger,
  todayIso,
} from "../added-at.js"
import {
  fetchedAtLedgerRelPath,
  hashJson,
  readFetchedAtLedger,
  resolveFetchedAt,
  serializeFetchedAtLedger,
  type FetchedAtLedger,
} from "../fetched-at.mjs"
import {
  promptLengthTiers,
  serializeTiers,
  type PromptLengthTier,
} from "../sources/openrouter-prompt-tiers.mjs"

/**
 * PINNED source. The OpenRouter `/api/v1/models` payload lists every route
 * the router exposes with per-token USD pricing. We never fetch it at build
 * or test time — only behind `--refresh`, which writes
 * `snapshots/llm-openrouter.json` so the next offline run is deterministic.
 */
const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models"

/**
 * Per-model endpoint list (hosting providers, their prices, quantization and
 * availability). Public, keyless, read-only. The pinned offline snapshot is
 * `snapshots/llm-openrouter-endpoints.json`; a `--refresh` run fetches each
 * endpoint list live and rewrites that snapshot alongside the generated file.
 */
const OPENROUTER_ENDPOINTS_URL_TEMPLATE =
  "https://openrouter.ai/api/v1/models/{id}/endpoints"
const ENDPOINTS_SNAPSHOT_ID = "llm-openrouter-endpoints"
const ENDPOINTS_SNAPSHOT_REL_PATH =
  `packages/catalog-sync/snapshots/${ENDPOINTS_SNAPSHOT_ID}.json`
/**
 * Auxiliary snapshot descriptor for the per-model endpoints panel. It is
 * exported for bookkeeping/documentation but deliberately NOT listed in
 * `llmOpenRouterGenerator.sources`: the URL is a per-model `{id}` fan-out,
 * not one literal endpoint that `fetchSource` or `refreshSources` could GET.
 */
export const OPENROUTER_ENDPOINTS_SOURCE: CatalogSource = {
  id: ENDPOINTS_SNAPSHOT_ID,
  url: OPENROUTER_ENDPOINTS_URL_TEMPLATE,
}
const ENDPOINTS_SOURCE = OPENROUTER_ENDPOINTS_SOURCE
/** Abort a stalled per-model endpoint request so retries can engage. */
const ENDPOINTS_FETCH_TIMEOUT_MS = 15_000
const __dirname = dirname(fileURLToPath(import.meta.url))

/** Repo-relative drop-in target for {@link @agentproto/model-catalog}. */
const OUTPUT_PATH = "packages/model-catalog/src/llm/openrouter-routes.generated.ts"

// ── Source schema ────────────────────────────────────────────────────────
// OpenRouter prices are STRINGS of USD-per-token (e.g. "0.000003" = $3/1M).
// `input_cache_read` / `input_cache_write` are optional and only present for
// models that support prompt caching (Anthropic, etc.). These are the REAL
// OpenRouter field names (verified against the live /v1/models payload) — an
// earlier draft used `cache_read`/`cache_write`, which never matched, so cache
// multipliers were silently always absent. passthrough() keeps the other live
// keys (web_search, image, audio, internal_reasoning, input_cache_write_1h)
// forward-compatible without a regenerate — we only read what we model.
// `overrides` (prompt-length tiers, time-of-day discounts) rides through
// passthrough() and is read by `promptLengthTiers`.

const PricingSchema = z
  .object({
    prompt: z.string().optional(),
    completion: z.string().optional(),
    input_cache_read: z.string().optional(),
    input_cache_write: z.string().optional(),
    input_cache_write_1h: z.string().optional(),
  })
  .passthrough()

// `created` is Unix seconds — OpenRouter's own route-creation timestamp,
// used to backfill `addedAt` for ids not already in the ledger (see
// `../added-at.ts`). Verified present on the live payload (2026-08-31).
const ModelSchema = z
  .object({
    id: z.string(),
    pricing: PricingSchema.optional(),
    created: z.number().optional(),
    reasoning: z.unknown().optional(),
    supported_parameters: z.array(z.string()).optional(),
    architecture: z
      .object({
        input_modalities: z.array(z.string()).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough()

const SnapshotSchema = z.object({
  data: z.array(ModelSchema),
})

// Per-endpoint pricing carries the same per-token USD strings as /v1/models,
// plus `input_cache_write` / `input_cache_write_1h` for providers that bill a
// separate cache-write rate (and that /v1/models' single lowest-provider row
// may omit). `provider_name` is the hosting provider; `tag` is OpenRouter's
// routing tag; `status` is its endpoint status (0 = available).
const EndpointPricingSchema = z
  .object({
    prompt: z.string().optional(),
    completion: z.string().optional(),
    input_cache_read: z.string().optional(),
    input_cache_write: z.string().optional(),
    input_cache_write_1h: z.string().optional(),
  })
  .passthrough()

const EndpointSchema = z
  .object({
    provider_name: z.string(),
    tag: z.string().nullable().optional(),
    pricing: EndpointPricingSchema.optional(),
    quantization: z.string().nullable().optional(),
    status: z.number().nullable().optional(),
  })
  .passthrough()

/** Live `GET /api/v1/models/{id}/endpoints` response. */
const EndpointsResponseSchema = z
  .object({
    data: z
      .object({
        endpoints: z.array(EndpointSchema),
      })
      .passthrough(),
  })
  .passthrough()

// Committed offline snapshot: model id -> compact endpoint rows. Per-model
// live responses are folded into this one sorted, deterministic map so the
// rest of the generator stays snapshot-first like every other source.
const CompactEndpointSchema = z
  .object({
    provider_name: z.string(),
    tag: z.string().optional(),
    pricing: z.record(z.string(), z.string()),
    quantization: z.string().optional(),
    status: z.number().optional(),
  })
  .passthrough()

const EndpointsSnapshotSchema = z
  .object({
    endpoints: z.record(z.string(), z.array(CompactEndpointSchema)),
  })
  .passthrough()

type EndpointSource = z.infer<typeof EndpointSchema>
type CompactEndpoint = z.infer<typeof CompactEndpointSchema>
type EndpointsSnapshot = { endpoints: Record<string, CompactEndpoint[]> }

// ── Output shape (mirrors model-catalog's LLMPricing) ────────────────────
// Drop-in for `packages/model-catalog/src/llm/openrouter-routes.generated.ts`.
// Structurally identical to LLMPricing — inputPer1M / outputPer1M in USD per
// 1M tokens, plus cacheReadMultiplier / cacheWriteMultiplier WHEN the source
// carries cache_read / cache_write. The existing committed file omits cache
// fields; this generator emits them when present (per the P3 spec: "plus
// cache fields if the source has them"). Fields are optional on LLMPricing,
// so the output remains drop-in compatible.

interface LLMPricingEndpointEntry {
  providerName: string
  tag?: string
  inputPer1M: number
  outputPer1M: number
  cacheReadMultiplier?: number
  cacheWriteMultiplier?: number
  cacheWrite1hMultiplier?: number
  quantization?: string
  available: boolean
  status?: number
}

interface LLMPricingSurchargeEntry {
  kind:
    | "web_search_per_request"
    | "per_request"
    | "image"
    | "audio"
    | "internal_reasoning"
    | "unknown"
  /**
   * USD per unit of `kind`, at full source precision (a per-token charge can
   * be below 1e-6); absent when the amount is unreadable or zero.
   */
  usd?: number
  /** The source's own price key, on `unknown` rows only. */
  key?: string
}

interface LLMPricingEntry {
  inputPer1M: number
  outputPer1M: number
  /** True when the source reports a variable price (`"-1"`); prices are 0 placeholders. */
  variablePricing?: boolean
  /** True when the source reports reasoning support for this model. */
  reasoning?: boolean
  /** Source's `supported_parameters` includes `tools`. */
  supportsTools?: boolean
  /** Source's `architecture.input_modalities` includes `image`. */
  supportsImageInput?: boolean
  cacheReadMultiplier?: number
  cacheWriteMultiplier?: number
  cacheWrite1hMultiplier?: number
  /** Per-hosting-provider rates from `/api/v1/models/{id}/endpoints`. */
  endpoints?: LLMPricingEndpointEntry[]
  /** ISO date those rows last changed. See `../fetched-at.mjs`. */
  endpointsAsOf?: string
  /** Non-token charges the source bills besides its token rates. */
  surcharges?: LLMPricingSurchargeEntry[]
  /** Prompt-length tiers from `pricing.overrides`. See `../sources/openrouter-prompt-tiers.mjs`. */
  tiers?: PromptLengthTier[]
  /** ISO date this id was first seen by a sync run. See `../added-at.ts`. */
  addedAt?: string
  vendor: string
  provider: "openrouter"
}

// ── Number helpers ──────────────────────────────────────────────────────

/** Round to 6 decimal places, killing binary-float noise from the per-token × 1e6 product. */
function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000
}

/**
 * A charge amount at full source precision: per-token charges are routinely
 * below the 1e-6 per-token rate grid (1e-7, 7.5e-8), and rounding them would
 * turn a billed charge into a free one in the generated file. Plain decimal
 * notation (`0.0000004`), never an exponent, so the generated file stays
 * readable and stable.
 */
function fmtCharge(n: number): string {
  if (!Number.isFinite(n)) return "0"
  const plain = `${n}`
  if (!plain.includes("e")) return plain
  return n.toFixed(20).replace(/\.?0+$/, "")
}

/** Convert a per-token USD string to USD-per-1M-tokens, or undefined if unpriced. */
function per1m(tokenPrice: string | undefined): number | undefined {
  if (tokenPrice === undefined) return undefined
  const n = Number(tokenPrice)
  if (!Number.isFinite(n) || n < 0) return undefined
  return round6(n * 1_000_000)
}

/** OpenRouter's `"-1"` sentinel means the route has a variable price. */
function isVariablePrice(tokenPrice: string | undefined): boolean {
  if (tokenPrice === undefined) return false
  const n = Number(tokenPrice)
  return Number.isFinite(n) && n < 0
}

/** Whether the source reports reasoning support for a model. */
function supportsReasoning(model: {
  reasoning?: unknown
  supported_parameters?: readonly string[]
}): boolean {
  if (model.reasoning === true) return true
  if (typeof model.reasoning === "object" && model.reasoning !== null) return true
  return model.supported_parameters?.includes("reasoning") === true
}

/** Tool calling support from the source's supported_parameters list. */
function supportsTools(model: { supported_parameters?: readonly string[] }): boolean | undefined {
  if (!model.supported_parameters) return undefined
  return model.supported_parameters.includes("tools")
}

/** Image input support from the source's architecture.input_modalities list. */
function supportsImageInput(model: {
  architecture?: { input_modalities?: readonly string[] }
}): boolean | undefined {
  const modalities = model.architecture?.input_modalities
  if (!modalities) return undefined
  return modalities.includes("image")
}

/** Shortest faithful decimal string (matches existing file: 1, 0.5, 0.7448, 1.25). */
function fmt(n: number): string {
  if (!Number.isFinite(n)) return "0"
  return `${round6(n)}`
}

/** Vendor slug = first segment of the OpenRouter route id (`vendor/model`). */
function vendorOf(id: string): string {
  if (!id.includes("/")) return id
  return id.split("/")[0] ?? id
}

/** Cache price ratios against the row's own input price (shared by route + endpoint rows). */
function cacheMultipliers(
  pricing: EndpointSource["pricing"] | undefined,
  inputPer1M: number
): Pick<
  LLMPricingEndpointEntry,
  "cacheReadMultiplier" | "cacheWriteMultiplier" | "cacheWrite1hMultiplier"
> {
  const out: Pick<
    LLMPricingEndpointEntry,
    "cacheReadMultiplier" | "cacheWriteMultiplier" | "cacheWrite1hMultiplier"
  > = {}
  if (!pricing || inputPer1M <= 0) return out
  const cacheReadPer1M = per1m(pricing.input_cache_read)
  const cacheWritePer1M = per1m(pricing.input_cache_write)
  const cacheWrite1hPer1M = per1m(pricing.input_cache_write_1h)
  if (cacheReadPer1M !== undefined && cacheReadPer1M > 0) {
    out.cacheReadMultiplier = round6(cacheReadPer1M / inputPer1M)
  }
  if (cacheWritePer1M !== undefined && cacheWritePer1M > 0) {
    out.cacheWriteMultiplier = round6(cacheWritePer1M / inputPer1M)
  }
  if (cacheWrite1hPer1M !== undefined && cacheWrite1hPer1M > 0) {
    out.cacheWrite1hMultiplier = round6(cacheWrite1hPer1M / inputPer1M)
  }
  return out
}

const SURCHARGE_KINDS: Readonly<Record<string, LLMPricingSurchargeEntry["kind"]>> = {
  web_search: "web_search_per_request",
  request: "per_request",
  image: "image",
  audio: "audio",
  internal_reasoning: "internal_reasoning",
}

/** Source price keys that are token rates or routing metadata, never a charge of their own. */
const TOKEN_PRICING_KEYS: ReadonlySet<string> = new Set([
  "prompt",
  "completion",
  "input_cache_read",
  "input_cache_write",
  "input_cache_write_1h",
  "overrides",
])

/**
 * Every charge the source bills besides its token rates. A known key maps to
 * its own kind; any other key is kept as `unknown` rather than dropped, so a
 * consumer bounding a call's cost never under-estimates on a key this
 * generator does not model yet. A `"-1"` (variable), non-numeric or zero
 * amount means the charge bills nothing readable, and is emitted without
 * `usd`: the charge exists, its amount is unknown, never free.
 *
 * Amounts are NOT rounded to the generated file's per-token grid: a per-token
 * charge can be far below 1e-6 (5e-7, 1e-7), and rounding it would turn a
 * billed charge into `usd: 0`.
 */
function surchargesFor(
  pricing: Record<string, unknown> | undefined
): LLMPricingSurchargeEntry[] | undefined {
  if (!pricing) return undefined
  const out: LLMPricingSurchargeEntry[] = []
  for (const key of Object.keys(pricing).sort()) {
    if (TOKEN_PRICING_KEYS.has(key)) continue
    const raw = pricing[key]
    const n = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN
    // A source that prices the key at zero bills nothing: not a charge at all.
    if (Number.isFinite(n) && n === 0) continue
    const amount = Number.isFinite(n) && n > 0 ? n : undefined
    // Own-property lookup: a source key such as `constructor` or `toString`
    // must not resolve to an inherited function and pass for a known kind.
    const known = Object.hasOwn(SURCHARGE_KINDS, key) ? SURCHARGE_KINDS[key] : undefined
    if (known) {
      out.push(amount === undefined ? { kind: known } : { kind: known, usd: amount })
      continue
    }
    out.push(
      amount === undefined
        ? { kind: "unknown", key }
        : { kind: "unknown", key, usd: amount }
    )
  }
  return out.length > 0 ? out : undefined
}

const COMPACT_PRICING_KEYS = [
  "prompt",
  "completion",
  "input_cache_read",
  "input_cache_write",
  "input_cache_write_1h",
] as const

/** Keep only the modelled endpoint fields, in a deterministic order. */
function compactEndpointList(endpoints: readonly EndpointSource[]): CompactEndpoint[] {
  const rows: CompactEndpoint[] = []
  for (const endpoint of endpoints) {
    const pricing: Record<string, string> = {}
    for (const key of COMPACT_PRICING_KEYS) {
      const value = endpoint.pricing?.[key]
      if (typeof value === "string") pricing[key] = value
    }
    // Canonical key order: provider_name, tag, pricing, quantization, status.
    const row: CompactEndpoint = {
      provider_name: endpoint.provider_name,
      ...(typeof endpoint.tag === "string" ? { tag: endpoint.tag } : {}),
      pricing,
      ...(typeof endpoint.quantization === "string"
        ? { quantization: endpoint.quantization }
        : {}),
      ...(typeof endpoint.status === "number" ? { status: endpoint.status } : {}),
    }
    rows.push(row)
  }
  rows.sort((a, b) => {
    const left = `${a.provider_name}\u0000${a.tag ?? ""}\u0000${a.quantization ?? ""}\u0000${a.status ?? ""}\u0000${JSON.stringify(a.pricing)}`
    const right = `${b.provider_name}\u0000${b.tag ?? ""}\u0000${b.quantization ?? ""}\u0000${b.status ?? ""}\u0000${JSON.stringify(b.pricing)}`
    return left < right ? -1 : left > right ? 1 : 0
  })
  return rows
}

function serializeEndpointsSnapshot(snapshot: EndpointsSnapshot): string {
  const sorted: EndpointsSnapshot = { endpoints: {} }
  for (const id of Object.keys(snapshot.endpoints).sort()) {
    sorted.endpoints[id] = snapshot.endpoints[id]!
  }
  return `${JSON.stringify(sorted, null, 2)}\n`
}

/** Convert one endpoint row into the generated per-provider pricing shape. */
function endpointEntry(endpoint: EndpointSource): LLMPricingEndpointEntry | undefined {
  const inputPer1M = per1m(endpoint.pricing?.prompt)
  const outputPer1M = per1m(endpoint.pricing?.completion)
  if (inputPer1M === undefined || outputPer1M === undefined) return undefined
  const entry: LLMPricingEndpointEntry = {
    providerName: endpoint.provider_name,
    inputPer1M,
    outputPer1M,
    available: endpoint.status === 0,
  }
  if (typeof endpoint.tag === "string" && endpoint.tag.length > 0) entry.tag = endpoint.tag
  Object.assign(entry, cacheMultipliers(endpoint.pricing, inputPer1M))
  if (typeof endpoint.quantization === "string") entry.quantization = endpoint.quantization
  if (typeof endpoint.status === "number") entry.status = endpoint.status
  return entry
}

function endpointsFor(
  id: string,
  snapshot: EndpointsSnapshot
): LLMPricingEndpointEntry[] | undefined {
  const rows = snapshot.endpoints[id]
  if (!rows || rows.length === 0) return undefined
  const entries: LLMPricingEndpointEntry[] = []
  for (const row of rows) {
    const entry = endpointEntry(row)
    if (entry) entries.push(entry)
  }
  if (entries.length === 0) return undefined
  entries.sort((a, b) => {
    const left = `${a.providerName}\u0000${a.tag ?? ""}\u0000${a.quantization ?? ""}\u0000${a.status ?? ""}`
    const right = `${b.providerName}\u0000${b.tag ?? ""}\u0000${b.quantization ?? ""}\u0000${b.status ?? ""}`
    return left < right ? -1 : left > right ? 1 : 0
  })
  return entries
}

/** Sleep between retries for a transient per-model endpoints failure. */
const delay = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

type EndpointFetchResult =
  | { ok: true; rows: CompactEndpoint[] }
  | { ok: false }

/**
 * Fetch one model's panel of hosting-provider endpoints. 404 means the model
 * has no separate endpoint list (a successful empty result). Transient errors
 * are retried twice. Other failures return `{ ok: false }` so a refresh can
 * keep the previously committed rows instead of silently dropping them.
 */
async function fetchModelEndpoints(id: string): Promise<EndpointFetchResult> {
  const url = `${OPENROUTER_MODELS_URL}/${id}/endpoints`
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: "GET",
        signal: AbortSignal.timeout(ENDPOINTS_FETCH_TIMEOUT_MS),
      })
      if (res.status === 404) return { ok: true, rows: [] }
      if (!res.ok) {
        const retryable = res.status === 429 || res.status >= 500
        if (retryable && attempt < 3) {
          await delay(attempt * 500)
          continue
        }
        process.stderr.write(
          `catalog-sync: llm:openrouter endpoints fetch failed for "${id}": ` +
            `${res.status} ${res.statusText}; keeping committed rows if any.\n`
        )
        return { ok: false }
      }
      const parsed = EndpointsResponseSchema.safeParse(await res.json())
      if (!parsed.success) {
        process.stderr.write(
          `catalog-sync: llm:openrouter endpoints payload for "${id}" did not match the expected shape; keeping committed rows if any.\n`
        )
        return { ok: false }
      }
      return { ok: true, rows: compactEndpointList(parsed.data.data.endpoints) }
    } catch (err) {
      if (attempt < 3) {
        await delay(attempt * 500)
        continue
      }
      process.stderr.write(
        `catalog-sync: llm:openrouter endpoints fetch failed for "${id}": ${
          err instanceof Error ? err.message : String(err)
        }; keeping committed rows if any.\n`
      )
      return { ok: false }
    }
  }
  return { ok: false }
}

/**
 * Fetch every model's live endpoint list in a bounded worker pool and fold it
 * into the same compact, sorted map the offline snapshot uses. Failed models
 * retain their previous committed rows so a rate-limit or outage window cannot
 * erase endpoint metadata.
 */
async function fetchLiveEndpointsSnapshot(
  modelIds: readonly string[],
  previous: EndpointsSnapshot
): Promise<EndpointsSnapshot> {
  const ids = [...modelIds].sort()
  const endpoints: Record<string, CompactEndpoint[]> = {}
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < ids.length) {
      const id = ids[cursor++]!
      const result = await fetchModelEndpoints(id)
      if (result.ok) {
        if (result.rows.length > 0) endpoints[id] = result.rows
        continue
      }
      const kept = previous.endpoints[id]
      if (kept && kept.length > 0) {
        endpoints[id] = kept
        process.stderr.write(
          `catalog-sync: llm:openrouter keeping ${kept.length} committed endpoint row(s) for "${id}" after failed refresh.\n`
        )
      }
    }
  }
  const workerCount = Math.min(8, ids.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return { endpoints }
}

/** Offline read: let missing/corrupt snapshots throw like every other source. */
async function readEndpointsSnapshot(ctx: GeneratorContext): Promise<EndpointsSnapshot> {
  const parsed = EndpointsSnapshotSchema.parse(await ctx.fetchSource(ENDPOINTS_SOURCE))
  return { endpoints: parsed.endpoints }
}

/**
 * Locate the package's committed snapshots directory. The generator module can
 * load from `src/generators/`, `dist/generators/`, or be inlined into a
 * `dist/<entry>.mjs` bundle, so walk up to the directory that owns
 * `snapshots/` instead of assuming a fixed depth below the package root.
 */
function committedEndpointsSnapshotPath(): string | undefined {
  let dir = __dirname
  for (let i = 0; i < 12; i++) {
    const snapshotsDir = join(dir, "snapshots")
    if (existsSync(snapshotsDir)) {
      return join(snapshotsDir, `${ENDPOINTS_SNAPSHOT_ID}.json`)
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/** Previous committed endpoints snapshot, used as the refresh fallback only. */
function readCommittedEndpointsSnapshot(): EndpointsSnapshot {
  const path = committedEndpointsSnapshotPath()
  if (!path || !existsSync(path)) return { endpoints: {} }
  try {
    const parsed = EndpointsSnapshotSchema.parse(JSON.parse(readFileSync(path, "utf8")))
    return { endpoints: parsed.endpoints }
  } catch (err) {
    process.stderr.write(
      `catalog-sync: llm:openrouter could not read committed endpoints snapshot: ${
        err instanceof Error ? err.message : String(err)
      }; rebuilding from live data.\n`
    )
    return { endpoints: {} }
  }
}

// ── Serialization ────────────────────────────────────────────────────────

function serializeEndpoint(e: LLMPricingEndpointEntry): string {
  const fields: string[] = [`providerName: ${JSON.stringify(e.providerName)}`]
  if (e.tag !== undefined) fields.push(`tag: ${JSON.stringify(e.tag)}`)
  fields.push(`inputPer1M: ${fmt(e.inputPer1M)}`)
  fields.push(`outputPer1M: ${fmt(e.outputPer1M)}`)
  if (e.cacheReadMultiplier !== undefined) {
    fields.push(`cacheReadMultiplier: ${fmt(e.cacheReadMultiplier)}`)
  }
  if (e.cacheWriteMultiplier !== undefined) {
    fields.push(`cacheWriteMultiplier: ${fmt(e.cacheWriteMultiplier)}`)
  }
  if (e.cacheWrite1hMultiplier !== undefined) {
    fields.push(`cacheWrite1hMultiplier: ${fmt(e.cacheWrite1hMultiplier)}`)
  }
  if (e.quantization !== undefined) {
    fields.push(`quantization: ${JSON.stringify(e.quantization)}`)
  }
  fields.push(`available: ${e.available}`)
  if (e.status !== undefined) fields.push(`status: ${e.status}`)
  return `{ ${fields.join(", ")} }`
}

function serializeSurcharge(s: LLMPricingSurchargeEntry): string {
  const fields: string[] = [`kind: ${JSON.stringify(s.kind)}`]
  if (s.key !== undefined) fields.push(`key: ${JSON.stringify(s.key)}`)
  if (s.usd !== undefined) fields.push(`usd: ${fmtCharge(s.usd)}`)
  return `{ ${fields.join(", ")} }`
}

function serializeEntry(e: LLMPricingEntry): string {
  const fields: string[] = [
    `inputPer1M: ${fmt(e.inputPer1M)}`,
    `outputPer1M: ${fmt(e.outputPer1M)}`,
  ]
  if (e.variablePricing) {
    fields.push(`variablePricing: ${e.variablePricing}`)
  }
  if (e.reasoning) {
    fields.push(`reasoning: ${e.reasoning}`)
  }
  if (e.supportsTools !== undefined) {
    fields.push(`supportsTools: ${e.supportsTools}`)
  }
  if (e.supportsImageInput !== undefined) {
    fields.push(`supportsImageInput: ${e.supportsImageInput}`)
  }
  if (e.cacheReadMultiplier !== undefined) {
    fields.push(`cacheReadMultiplier: ${fmt(e.cacheReadMultiplier)}`)
  }
  if (e.cacheWriteMultiplier !== undefined) {
    fields.push(`cacheWriteMultiplier: ${fmt(e.cacheWriteMultiplier)}`)
  }
  if (e.cacheWrite1hMultiplier !== undefined) {
    fields.push(`cacheWrite1hMultiplier: ${fmt(e.cacheWrite1hMultiplier)}`)
  }
  if (e.endpoints !== undefined && e.endpoints.length > 0) {
    const items = e.endpoints.map(endpoint => `      ${serializeEndpoint(endpoint)},`)
    fields.push(`endpoints: [\n${items.join("\n")}\n    ]`)
    if (e.endpointsAsOf !== undefined) {
      fields.push(`endpointsAsOf: ${JSON.stringify(e.endpointsAsOf)}`)
    }
  }
  if (e.tiers !== undefined) {
    fields.push(serializeTiers(e.tiers))
  }
  if (e.surcharges !== undefined && e.surcharges.length > 0) {
    const items = e.surcharges.map(surcharge => serializeSurcharge(surcharge))
    fields.push(`surcharges: [${items.join(", ")}]`)
  }
  if (e.addedAt !== undefined) {
    fields.push(`addedAt: ${JSON.stringify(e.addedAt)}`)
  }
  fields.push(`vendor: ${JSON.stringify(e.vendor)}`)
  fields.push(`provider: ${JSON.stringify(e.provider)}`)
  return `{\n    ${fields.join(",\n    ")},\n  }`
}

function serializeFile(entries: Record<string, LLMPricingEntry>): string {
  const ids = Object.keys(entries).sort()
  const providers = Array.from(new Set(ids.map(vendorOf))).sort()

  const lines: string[] = [
    "// AUTO-GENERATED by @agentproto/catalog-sync (llm:openrouter).",
    "// Do not edit by hand — re-run `pnpm --filter @agentproto/catalog-sync generate`.",
    `// Source: ${OPENROUTER_MODELS_URL}`,
    `// Source: ${OPENROUTER_ENDPOINTS_URL_TEMPLATE} (per-hosting-provider endpoints)`,
    "// Pricing carries provider USD (inputPer1M / outputPer1M) plus cache",
    "// multipliers (cacheReadMultiplier / cacheWriteMultiplier /",
    "// cacheWrite1hMultiplier) derived from the source's input_cache_read /",
    "// input_cache_write / input_cache_write_1h per-token fields when present.",
    "// variablePricing marks routes whose source price is \"-1\" (variable);",
    "// their inputPer1M / outputPer1M placeholders are always 0, never negative.",
    "// reasoning is true when the source reports reasoning support.",
    "// supportsTools / supportsImageInput are the source's supported_parameters",
    "// tools flag and input_modalities image flag when the source carries them.",
    "// endpoints are the hosting providers' own rates from the per-model",
    "// /endpoints route: inputPer1M / outputPer1M, the same cache multipliers,",
    "// quantization, and availability (status 0 = available). endpointsAsOf is",
    "// the ISO date those rows were last seen to change (see",
    "// packages/catalog-sync/src/fetched-at.mjs) — NOT the date of the last",
    "// sync run, so a stale panel reports its real age.",
    "// tiers are the source's prompt-length price overrides (min_prompt_tokens).",
    "// surcharges are the charges the source bills besides its token rates",
    "// (per-search, per-request, per image/audio token, internal reasoning);",
    "// a price key this sync does not model yet is kept as kind \"unknown\".",
    "// addedAt is the ISO date this id was first seen by a sync run — backfilled",
    "// from the source's own `created` timestamp, then NEVER mutated; see",
    "// packages/catalog-sync/src/added-at.ts and the package README.",
    "",
    'import type { LLMPricing } from "./catalog.js"',
    "",
    "export const OPENROUTER_ROUTES: Record<string, LLMPricing> = {",
  ]
  for (const id of ids) {
    lines.push(`  ${JSON.stringify(id)}: ${serializeEntry(entries[id]!)},`)
  }
  lines.push("}")
  lines.push("")
  lines.push("/** Provider slugs treated as OpenRouter routes by the picker. */")
  lines.push("export const OPENROUTER_PROVIDERS: readonly string[] = [")
  for (const p of providers) {
    lines.push(`  ${JSON.stringify(p)},`)
  }
  lines.push("]")
  lines.push("")
  return lines.join("\n")
}

// ── Generator ───────────────────────────────────────────────────────────

const LEDGER_ID = "llm-openrouter"
/**
 * `fetchedAt` ledger for the per-hosting-provider rows — one entry per route,
 * keyed by its id and hashed over the rows we emit. Kept apart from
 * {@link LEDGER_ID}: `addedAt` is a first-seen date, this is a last-changed
 * date, and one shared ledger would let either restamp the other. See
 * `../fetched-at.mjs`.
 */
const ENDPOINTS_LEDGER_ID = "llm-openrouter-endpoints"

async function generate(ctx: GeneratorContext): Promise<GeneratedFiles> {
  const src = sources[0]
  if (!src) throw new Error("llm:openrouter: no source configured")
  const parsed = SnapshotSchema.parse(await ctx.fetchSource(src))

  // Offline: read the committed endpoints snapshot through the same
  // snapshot-first contract as the main source. Refresh: fetch every model's
  // public /endpoints route live and emit the refreshed snapshot file too.
  const endpointsSnapshot = ctx.refresh
    ? await fetchLiveEndpointsSnapshot(
        parsed.data.map(model => model.id),
        readCommittedEndpointsSnapshot()
      )
    : await readEndpointsSnapshot(ctx)

  const entries: Record<string, LLMPricingEntry> = {}
  const createdAt: Record<string, string> = {}
  const today = todayIso()
  const previousEndpointsLedger = readFetchedAtLedger(ENDPOINTS_LEDGER_ID)
  const endpointsLedger: FetchedAtLedger = {}
  for (const model of parsed.data) {
    const pricing = model.pricing
    if (!pricing) continue
    const variablePricing =
      isVariablePrice(pricing.prompt) || isVariablePrice(pricing.completion)
    const inputPer1M = isVariablePrice(pricing.prompt) ? 0 : per1m(pricing.prompt)
    const outputPer1M = isVariablePrice(pricing.completion) ? 0 : per1m(pricing.completion)
    if (inputPer1M === undefined || outputPer1M === undefined) continue
    // Charges billed besides the tokens (a flat per-request price, a billed
    // search). Read before the free-route skip: a route with zero token rates
    // is NOT free when it bills one of these.
    const surcharges = surchargesFor(pricing)
    // Skip unpriced routes (zero pricing, e.g. free routes) unless the source
    // explicitly marks the price as variable, or the route bills a charge
    // that a zero token rate does not cover.
    if (!variablePricing && inputPer1M === 0 && outputPer1M === 0 && !surcharges) continue

    const tools = supportsTools(model)
    const imageInput = supportsImageInput(model)
    const entry: LLMPricingEntry = {
      inputPer1M,
      outputPer1M,
      ...(variablePricing ? { variablePricing: true } : {}),
      ...(supportsReasoning(model) ? { reasoning: true } : {}),
      ...(tools !== undefined ? { supportsTools: tools } : {}),
      ...(imageInput !== undefined ? { supportsImageInput: imageInput } : {}),
      vendor: vendorOf(model.id),
      provider: "openrouter",
    }

    if (!variablePricing) Object.assign(entry, cacheMultipliers(pricing, inputPer1M))
    const endpoints = endpointsFor(model.id, endpointsSnapshot)
    if (endpoints) {
      entry.endpoints = endpoints
      // Date of the READ these rows come from: a hash of the rows themselves,
      // so an unchanged panel keeps its committed date (a weekly refresh that
      // sees the same rates must not claim they were re-observed today).
      const stamped = resolveFetchedAt(
        previousEndpointsLedger,
        model.id,
        hashJson(endpoints),
        today
      )
      endpointsLedger[model.id] = stamped.entry
      entry.endpointsAsOf = stamped.entry.fetchedAt
    }
    const tiers = promptLengthTiers(pricing)
    if (tiers) entry.tiers = tiers
    if (surcharges) entry.surcharges = surcharges

    entries[model.id] = entry
    if (model.created !== undefined) createdAt[model.id] = isoDateFromUnixSeconds(model.created)
  }

  const ledger = computeAddedAtLedger(
    Object.keys(entries),
    readLedger(LEDGER_ID),
    createdAt,
    todayIso()
  )
  for (const [id, entry] of Object.entries(entries)) entry.addedAt = ledger[id]

  const files: GeneratedFiles = {
    [OUTPUT_PATH]: serializeFile(entries),
    [ledgerRelPath(LEDGER_ID)]: serializeLedger(ledger),
    [fetchedAtLedgerRelPath(ENDPOINTS_LEDGER_ID)]: serializeFetchedAtLedger(endpointsLedger),
  }
  if (ctx.refresh) {
    files[ENDPOINTS_SNAPSHOT_REL_PATH] = serializeEndpointsSnapshot(endpointsSnapshot)
  }
  return files
}

const sources = [{ id: "llm-openrouter", url: OPENROUTER_MODELS_URL }]

export const llmOpenRouterGenerator = defineGenerator({
  name: "llm:openrouter",
  modality: "llm",
  sources,
  generate,
})
