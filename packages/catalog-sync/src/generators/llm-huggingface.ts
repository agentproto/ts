import { z } from "zod"

import { defineGenerator, type GeneratedFiles, type GeneratorContext } from "../types.js"
import { todayIso } from "../added-at.js"
import {
  fetchedAtLedgerRelPath,
  hashJson,
  readFetchedAtLedger,
  resolveFetchedAt,
  serializeFetchedAtLedger,
  type FetchedAtLedger,
} from "../fetched-at.mjs"

/**
 * PINNED source. The HuggingFace router `/v1/models` payload lists every
 * model the router knows about, each carrying a per-model `providers[]`
 * array — one entry per inference provider currently serving it. We never
 * fetch it at build or test time — only behind `--refresh`, which writes
 * `snapshots/llm-huggingface.json` so the next offline run is deterministic.
 * No auth required — the listing endpoint returns HTTP 200 unauthenticated
 * (verified 2026-07-18).
 */
const HUGGINGFACE_MODELS_URL = "https://router.huggingface.co/v1/models"

/** Repo-relative drop-in target for {@link @agentproto/model-catalog}. */
const OUTPUT_PATH = "packages/model-catalog/src/llm/huggingface-routes.generated.ts"

/** `fetchedAt` ledger for the per-host rows: one entry per wire id, hashed over
 *  the rows emitted for it (see `../fetched-at.mjs`). */
const LEDGER_ID = "llm-huggingface"

// ── Source schema ────────────────────────────────────────────────────────
// Every per-provider field except `provider`/`status` is optional — some
// entries are sparse (provider+status only). `pricing.input`/`pricing.output`
// are USD-PER-1M-TOKENS NUMBERS (unlike OpenRouter's per-token strings),
// already at the scale LLMPricing expects — no ×1e6 conversion needed.
// passthrough() keeps unread live fields (owned_by, architecture, is_free,
// throughput, …) forward-compatible without a regenerate — we only read
// what we model.

const HFProviderSchema = z
  .object({
    provider: z.string(),
    /** Human name of the host (`"Amazon Bedrock"`); the slug above is
     *  `"amazon-bedrock"`. Absent on a few sparse entries. */
    provider_name: z.string().optional(),
    status: z.string(),
    context_length: z.number().optional(),
    /** What the host serves the weights at (`"bf16"`, `"fp8"`, …). */
    quantization: z.string().optional(),
    pricing: z
      .object({
        input: z.number().optional(),
        output: z.number().optional(),
        /** Cache-read rate, same USD-per-1M scale as `input`. */
        input_cache_read: z.number().optional(),
      })
      .optional(),
    supports_tools: z.boolean().optional(),
    supports_structured_output: z.boolean().optional(),
  })
  .passthrough()

const HFModelSchema = z
  .object({
    id: z.string(),
    reasoning: z.unknown().optional(),
    architecture: z
      .object({
        input_modalities: z.array(z.string()).optional(),
      })
      .passthrough()
      .optional(),
    providers: z.array(HFProviderSchema).optional(),
  })
  .passthrough()

const SnapshotSchema = z.object({
  data: z.array(HFModelSchema),
})

// ── Output shape (drop-in for model-catalog's route-identity resolver) ────

interface HuggingFaceRouteProviderEntry {
  provider: string
  /** Human name of the host, when the source carries one. */
  providerName?: string
  status: string
  contextLength?: number
  inputPer1M?: number
  outputPer1M?: number
  /** Cache-read rate as a ratio of this host's `inputPer1M` (the same
   *  convention `LLMPricingEndpoint` uses). */
  cacheReadMultiplier?: number
  quantization?: string
  supportsTools?: boolean
  supportsStructuredOutput?: boolean
}

interface HuggingFaceRouteEntry {
  wireId: string
  reasoning?: boolean
  supportsImageInput?: boolean
  providers: HuggingFaceRouteProviderEntry[]
  /** ISO date the provider rows below last CHANGED. See `../fetched-at.mjs`. */
  fetchedAt?: string
}

// ── Number helpers ──────────────────────────────────────────────────────

/** Round to 4 decimal places, killing binary-float noise from the source payload. */
function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000
}

/** Cache-read price as a ratio of the host's own input price — the convention
 *  `LLMPricingEndpoint.cacheReadMultiplier` uses. Absent when the host quotes no
 *  cache rate, or when the input price is zero (no ratio exists). */
function cacheReadRatio(inputPer1M?: number, cacheReadPer1M?: number): number | undefined {
  if (inputPer1M === undefined || cacheReadPer1M === undefined || inputPer1M <= 0) return undefined
  return round4(cacheReadPer1M / inputPer1M)
}

// ── Serialization ────────────────────────────────────────────────────────

function serializeProvider(p: HuggingFaceRouteProviderEntry): string {
  const fields: string[] = [
    `provider: ${JSON.stringify(p.provider)}`,
    `status: ${JSON.stringify(p.status)}`,
  ]
  if (p.providerName !== undefined) fields.push(`providerName: ${JSON.stringify(p.providerName)}`)
  if (p.contextLength !== undefined) fields.push(`contextLength: ${p.contextLength}`)
  if (p.inputPer1M !== undefined) fields.push(`inputPer1M: ${p.inputPer1M}`)
  if (p.outputPer1M !== undefined) fields.push(`outputPer1M: ${p.outputPer1M}`)
  if (p.cacheReadMultiplier !== undefined) {
    fields.push(`cacheReadMultiplier: ${p.cacheReadMultiplier}`)
  }
  if (p.quantization !== undefined) fields.push(`quantization: ${JSON.stringify(p.quantization)}`)
  if (p.supportsTools !== undefined) fields.push(`supportsTools: ${p.supportsTools}`)
  if (p.supportsStructuredOutput !== undefined) {
    fields.push(`supportsStructuredOutput: ${p.supportsStructuredOutput}`)
  }
  return `      {\n        ${fields.join(",\n        ")},\n      }`
}

function serializeEntry(id: string, e: HuggingFaceRouteEntry): string {
  const providerLines = e.providers.map(serializeProvider).join(",\n")
  const capabilityLines: string[] = []
  if (e.reasoning !== undefined) capabilityLines.push(`    reasoning: ${e.reasoning},`)
  if (e.supportsImageInput !== undefined) {
    capabilityLines.push(`    supportsImageInput: ${e.supportsImageInput},`)
  }
  const fetchedAtLine =
    e.fetchedAt === undefined ? [] : [`    fetchedAt: ${JSON.stringify(e.fetchedAt)},`]
  return [
    `  ${JSON.stringify(id)}: {`,
    `    wireId: ${JSON.stringify(e.wireId)},`,
    ...capabilityLines,
    `    providers: [`,
    providerLines,
    `    ],`,
    ...fetchedAtLine,
    `  },`,
  ].join("\n")
}

function serializeFile(entries: Record<string, HuggingFaceRouteEntry>): string {
  const ids = Object.keys(entries).sort()

  const lines: string[] = [
    "// AUTO-GENERATED by @agentproto/catalog-sync (llm:huggingface).",
    "// Do not edit by hand — re-run `pnpm --filter @agentproto/catalog-sync generate`.",
    `// Source: ${HUGGINGFACE_MODELS_URL}`,
    "// Per-model LIVE inference providers from the HuggingFace router. HF wire",
    "// ids are case-sensitive and preserved verbatim. Provider entries are",
    "// SPARSE on some models — every field below except provider/status is",
    "// optional and emitted only when the upstream response carries it. Only",
    '// providers with status === "live" are kept; models with zero live',
    "// providers are skipped. inputPer1M/outputPer1M are USD per 1M tokens",
    "// (HuggingFace router convention — already at that scale, unlike",
    "// OpenRouter's per-token strings). reasoning and supportsImageInput are",
    "// model-level capabilities from the source's reasoning metadata and",
    "// architecture.input_modalities; absent when the source carries neither.",
    "// providerName is the host's human name (`Amazon Bedrock`) while `provider`",
    "// stays the slug you pin with `:slug@huggingface`; cacheReadMultiplier is",
    "// the host's cache-read rate as a ratio of its own inputPer1M;",
    "// quantization is what the host serves. fetchedAt is the ISO date the",
    "// host rows last CHANGED (see packages/catalog-sync/src/fetched-at.mjs),",
    "// not the date of the last sync run.",
    "",
    "export interface HuggingFaceRouteProvider {",
    "  provider: string",
    "  providerName?: string",
    "  status: string",
    "  contextLength?: number",
    "  inputPer1M?: number",
    "  outputPer1M?: number",
    "  cacheReadMultiplier?: number",
    "  quantization?: string",
    "  supportsTools?: boolean",
    "  supportsStructuredOutput?: boolean",
    "}",
    "",
    "export interface HuggingFaceRoute {",
    "  wireId: string",
    "  reasoning?: boolean",
    "  supportsImageInput?: boolean",
    "  providers: HuggingFaceRouteProvider[]",
    "  fetchedAt?: string",
    "}",
    "",
    "export const HUGGINGFACE_ROUTES: Record<string, HuggingFaceRoute> = {",
  ]
  for (const id of ids) {
    lines.push(serializeEntry(id, entries[id]!))
  }
  lines.push("}")
  lines.push("")
  return lines.join("\n")
}

// ── Generator ───────────────────────────────────────────────────────────

async function generate(ctx: GeneratorContext): Promise<GeneratedFiles> {
  const src = sources[0]
  if (!src) throw new Error("llm:huggingface: no source configured")
  const parsed = SnapshotSchema.parse(await ctx.fetchSource(src))

  const today = todayIso()
  const previousLedger = readFetchedAtLedger(LEDGER_ID)
  const ledger: FetchedAtLedger = {}
  const entries: Record<string, HuggingFaceRouteEntry> = {}
  for (const model of parsed.data) {
    const liveProviders = (model.providers ?? []).filter((p) => p.status === "live")
    if (liveProviders.length === 0) continue

    const providers: HuggingFaceRouteProviderEntry[] = liveProviders
      .map((p) => {
        const entry: HuggingFaceRouteProviderEntry = {
          provider: p.provider,
          status: p.status,
        }
        if (p.provider_name !== undefined) entry.providerName = p.provider_name
        if (p.context_length !== undefined) entry.contextLength = p.context_length
        if (p.pricing?.input !== undefined) entry.inputPer1M = round4(p.pricing.input)
        if (p.pricing?.output !== undefined) entry.outputPer1M = round4(p.pricing.output)
        const cacheRead = cacheReadRatio(entry.inputPer1M, p.pricing?.input_cache_read)
        if (cacheRead !== undefined) entry.cacheReadMultiplier = cacheRead
        if (p.quantization !== undefined) entry.quantization = p.quantization
        if (p.supports_tools !== undefined) entry.supportsTools = p.supports_tools
        if (p.supports_structured_output !== undefined) {
          entry.supportsStructuredOutput = p.supports_structured_output
        }
        return entry
      })
      .sort((a, b) => a.provider.localeCompare(b.provider))

    const reasoning =
      model.reasoning === true
        ? true
        : model.reasoning === false
          ? false
          : typeof model.reasoning === "object" && model.reasoning !== null
            ? true
            : undefined
    const supportsImageInput = model.architecture?.input_modalities
      ? model.architecture.input_modalities.includes("image")
      : undefined
    // Date of the read this panel comes from: hashed over the rows themselves,
    // so an unchanged panel keeps its committed date (a weekly refresh that
    // re-reads the same prices must not claim they moved today).
    const stamped = resolveFetchedAt(previousLedger, model.id, hashJson(providers), today)
    ledger[model.id] = stamped.entry

    entries[model.id] = {
      wireId: model.id,
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(supportsImageInput !== undefined ? { supportsImageInput } : {}),
      providers,
      fetchedAt: stamped.entry.fetchedAt,
    }
  }

  return {
    [OUTPUT_PATH]: serializeFile(entries),
    [fetchedAtLedgerRelPath(LEDGER_ID)]: serializeFetchedAtLedger(ledger),
  }
}

const sources = [
  {
    id: "llm-huggingface",
    url: HUGGINGFACE_MODELS_URL,
  },
]

export const llmHuggingfaceGenerator = defineGenerator({
  name: "llm:huggingface",
  modality: "llm",
  sources,
  generate,
})
