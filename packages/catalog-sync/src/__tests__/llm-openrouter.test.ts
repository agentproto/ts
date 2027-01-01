import { describe, it, expect, vi } from "vitest"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  llmOpenRouterGenerator,
  OPENROUTER_ENDPOINTS_SOURCE,
} from "../generators/llm-openrouter.js"
import { runGenerators } from "../runner.js"
import type { GeneratorContext } from "../types.js"

const HERE = dirname(fileURLToPath(import.meta.url))
// packages/catalog-sync/src/__tests__/ → packages/catalog-sync/snapshots/
const SNAPSHOTS_DIR = join(HERE, "..", "..", "snapshots")

/**
 * OFFLINE context — reads the committed snapshot from disk. NEVER hits the
 * network (refresh=false + a committed snapshot is the contract). If the
 * snapshot is missing this throws, which is the correct test-env failure.
 */
function offlineCtx(): GeneratorContext {
  return {
    refresh: false,
    async fetchSource(src) {
      const snap = join(SNAPSHOTS_DIR, `${src.id}.json`)
      return JSON.parse(await readFile(snap, "utf8"))
    },
  }
}

const OUTPUT_PATH = "packages/model-catalog/src/llm/openrouter-routes.generated.ts"
const LEDGER_PATH = "packages/catalog-sync/ledger/llm-openrouter.json"
const ENDPOINTS_LEDGER_PATH = "packages/catalog-sync/ledger/llm-openrouter-endpoints.json"

interface SnapshotRoute {
  id: string
  pricing?: {
    prompt?: string
    completion?: string
    input_cache_read?: string
    input_cache_write?: string
    input_cache_write_1h?: string
    /** Non-token charges the source also carries (e.g. per-search, per-image). */
    [key: string]: unknown
  }
}

/** The committed OpenRouter payload, typed only as far as these tests read it. */
async function snapshotRoutes(): Promise<SnapshotRoute[]> {
  const raw = await readFile(join(SNAPSHOTS_DIR, "llm-openrouter.json"), "utf8")
  return (JSON.parse(raw) as { data: SnapshotRoute[] }).data
}

// No local copy of the generator's `round6` / `per1m`: a mirror of its
// arithmetic would keep agreeing with a generator that changed its rounding.
// The multipliers are compared as ratios, to the generator's own 6 decimals.
/** The numeric value of a `name: <number>` field inside one entry block. */
function multiplier(block: string, name: string): number | undefined {
  const found = new RegExp(`${name}: (-?[0-9][0-9.eE+-]*)`).exec(block)
  return found ? Number(found[1]) : undefined
}

/** A per-token USD price string as a plain number, for ratio comparisons. */
const tokenPrice = (price: string): number => Number(price)

/** Isolate one route's serialized block, or "" when the route wasn't emitted. */
function entryBlock(src: string, id: string): string {
  const marker = `  ${JSON.stringify(id)}: {`
  const start = src.indexOf(marker)
  if (start === -1) return ""
  const nextTop = src.indexOf('\n  "', start + marker.length)
  return nextTop === -1 ? src.slice(start) : src.slice(start, nextTop)
}

describe("llm:openrouter generator", () => {
  it("emits the drop-in file plus its addedAt and fetched-at ledgers", async () => {
    const files = await llmOpenRouterGenerator.generate(offlineCtx())
    expect(Object.keys(files).sort()).toEqual(
      [LEDGER_PATH, ENDPOINTS_LEDGER_PATH, OUTPUT_PATH].sort()
    )
  })

  it("stamps the per-host rows with the date they last changed", async () => {
    const files = await llmOpenRouterGenerator.generate(offlineCtx())
    const src = files[OUTPUT_PATH]!
    // Every route that publishes a provider panel carries its date, and the
    // date only advances when those rows move (see fetched-at.mjs).
    const withEndpoints = src.split('\n  "').slice(1).filter(block => block.includes("endpoints: ["))
    expect(withEndpoints.length).toBeGreaterThan(0)
    for (const block of withEndpoints) {
      expect(block).toMatch(/endpointsAsOf: "\d{4}-\d{2}-\d{2}"/)
    }
    const ledger = JSON.parse(files[ENDPOINTS_LEDGER_PATH]!)
    expect(Object.keys(ledger).length).toBeGreaterThan(0)
    for (const entry of Object.values(ledger) as Array<{ hash: string; fetchedAt: string }>) {
      expect(entry.hash).toMatch(/^[0-9a-f]{64}$/)
      expect(entry.fetchedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
  })

  it("emits a parseable OPENROUTER_ROUTES map with ≥1 entry", async () => {
    const files = await llmOpenRouterGenerator.generate(offlineCtx())
    const src = files[OUTPUT_PATH]!
    expect(src).toBeTruthy()

    // Structural anchors mirroring the committed drop-in shape.
    expect(src).toContain('import type { LLMPricing } from "./catalog.js"')
    expect(src).toContain("export const OPENROUTER_ROUTES: Record<string, LLMPricing> = {")
    expect(src).toContain("export const OPENROUTER_PROVIDERS: readonly string[] = [")

    // Entry count = number of `inputPer1M:` occurrences. The committed
    // snapshot is the FULL live OpenRouter /v1/models payload (see the
    // generator's own doc comment — "every route the router exposes"), so
    // its size legitimately grows/shrinks as OpenRouter's catalog changes.
    // ≥1 is the real contract floor; asserting an exact count here would
    // just re-break on every refresh.
    const entryCount = (src.match(/inputPer1M:/g) ?? []).length
    expect(entryCount).toBeGreaterThanOrEqual(1)

    // Cache multipliers, computed from whichever snapshot routes carry the
    // source fields rather than from a named route. A pinned route id reddens
    // the sync PR the day the router retires it, and nothing in that PR can
    // fix the test (that is how #3484 broke on the Groq side).
    const routes = await snapshotRoutes()
    const priced = routes.filter(
      r => Number(r.pricing?.prompt) > 0 && Number(r.pricing?.completion) > 0
    )

    // Anthropic prompt caching: each cache field is emitted as a ratio against
    // that same route's prompt price.
    const cacheReadRoute = priced.find(r => Number(r.pricing?.input_cache_read) > 0)
    expect(cacheReadRoute, "a snapshot route priced with input_cache_read").toBeDefined()
    expect(
      multiplier(entryBlock(src, cacheReadRoute!.id), "cacheReadMultiplier"),
      cacheReadRoute!.id
    ).toBeCloseTo(tokenPrice(cacheReadRoute!.pricing!.input_cache_read!) / tokenPrice(cacheReadRoute!.pricing!.prompt!), 6)

    const cacheWriteRoute = priced.find(r => Number(r.pricing?.input_cache_write) > 0)
    expect(cacheWriteRoute, "a snapshot route priced with input_cache_write").toBeDefined()
    expect(
      multiplier(entryBlock(src, cacheWriteRoute!.id), "cacheWriteMultiplier"),
      cacheWriteRoute!.id
    ).toBeCloseTo(tokenPrice(cacheWriteRoute!.pricing!.input_cache_write!) / tokenPrice(cacheWriteRoute!.pricing!.prompt!), 6)

    // The 1-hour write rate (input_cache_write_1h) is emitted next to it.
    const cacheWrite1hRoute = priced.find(r => Number(r.pricing?.input_cache_write_1h) > 0)
    expect(cacheWrite1hRoute, "a snapshot route priced with input_cache_write_1h").toBeDefined()
    expect(
      multiplier(entryBlock(src, cacheWrite1hRoute!.id), "cacheWrite1hMultiplier"),
      cacheWrite1hRoute!.id
    ).toBeCloseTo(tokenPrice(cacheWrite1hRoute!.pricing!.input_cache_write_1h!) / tokenPrice(cacheWrite1hRoute!.pricing!.prompt!), 6)

    // And a route the source prices WITHOUT cache fields carries none.
    const noCacheRoute = priced.find(
      r => !r.pricing?.input_cache_read && !r.pricing?.input_cache_write && !r.pricing?.input_cache_write_1h
    )
    expect(noCacheRoute, "a priced snapshot route without cache fields").toBeDefined()
    // Only the flat route fields: per-host endpoints below may legitimately
    // publish their own cache prices for the same route.
    const noCacheBlock = entryBlock(src, noCacheRoute!.id).split("endpoints:")[0]!
    expect(noCacheBlock).toContain("inputPer1M:")
    expect(noCacheBlock).not.toContain("cacheReadMultiplier")
    expect(noCacheBlock).not.toContain("cacheWriteMultiplier")

    // Providers list: derived + sorted + deduped.
    expect(src).toContain('"anthropic",')
    expect(src).toContain('"openai",')
  })

  it("is byte-identical across two generate calls (deterministic)", async () => {
    const a = await llmOpenRouterGenerator.generate(offlineCtx())
    const b = await llmOpenRouterGenerator.generate(offlineCtx())
    expect(a).toEqual(b)
  })

  it("emits per-host endpoint panels from the committed endpoints snapshot", async () => {
    const files = await llmOpenRouterGenerator.generate(offlineCtx())
    const src = files[OUTPUT_PATH]!
    const raw = await readFile(join(SNAPSHOTS_DIR, "llm-openrouter-endpoints.json"), "utf8")
    const snapshot = JSON.parse(raw) as { endpoints: Record<string, unknown[]> }
    const id = Object.keys(snapshot.endpoints).find(candidate =>
      entryBlock(src, candidate).includes("endpoints:")
    )
    expect(id, "an emitted route with an endpoints panel").toBeDefined()
    expect(entryBlock(src, id!)).toContain("providerName:")
  })

  it("emits per-host pricing, cache multipliers, quantization and availability", async () => {
    const main = {
      data: [
        {
          id: "vendor/model",
          pricing: { prompt: "0.000001", completion: "0.000002" },
        },
      ],
    }
    const endpoints = {
      endpoints: {
        "vendor/model": [
          {
            provider_name: "Host A",
            tag: "host-a/fp8",
            pricing: {
              prompt: "0.000001",
              completion: "0.000002",
              input_cache_read: "0.0000001",
              input_cache_write: "0.00000125",
              input_cache_write_1h: "0.000002",
            },
            quantization: "fp8",
            status: 0,
          },
          {
            provider_name: "Host B",
            pricing: { prompt: "0.0000005", completion: "0.000001" },
            quantization: "int4",
            status: -2,
          },
        ],
      },
    }
    const ctx: GeneratorContext = {
      refresh: false,
      async fetchSource(src) {
        return src.id === "llm-openrouter" ? main : endpoints
      },
    }
    const files = await llmOpenRouterGenerator.generate(ctx)
    const block = entryBlock(files[OUTPUT_PATH]!, "vendor/model")
    expect(block).toContain(
      'providerName: "Host A", tag: "host-a/fp8", inputPer1M: 1, outputPer1M: 2, cacheReadMultiplier: 0.1, cacheWriteMultiplier: 1.25, cacheWrite1hMultiplier: 2, quantization: "fp8", available: true, status: 0'
    )
    expect(block).toContain(
      'providerName: "Host B", inputPer1M: 0.5, outputPer1M: 1, quantization: "int4", available: false, status: -2'
    )
    // Endpoint cache multipliers must not leak onto the flat route fields.
    expect(block.slice(0, block.indexOf("endpoints:"))).not.toContain("cacheReadMultiplier")
  })

  it("refreshes per-model endpoints from the live route and emits the snapshot", async () => {
    const main = {
      data: [
        { id: "vendor/a", pricing: { prompt: "0.000001", completion: "0.000002" } },
        { id: "vendor/missing", pricing: { prompt: "0.000001", completion: "0.000002" } },
      ],
    }
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url === "https://openrouter.ai/api/v1/models/vendor/a/endpoints") {
        return new Response(
          JSON.stringify({
            data: {
              endpoints: [
                {
                  provider_name: "Host A",
                  pricing: {
                    prompt: "0.000001",
                    completion: "0.000002",
                    input_cache_write: "0.00000125",
                  },
                  quantization: "bf16",
                  status: 0,
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )
      }
      if (url === "https://openrouter.ai/api/v1/models/vendor/missing/endpoints") {
        return new Response("", { status: 404 })
      }
      return new Response("", { status: 500 })
    })
    vi.stubGlobal("fetch", fetchMock)
    try {
      const files = await llmOpenRouterGenerator.generate({
        refresh: true,
        async fetchSource() {
          return main
        },
      })
      expect(fetchMock).toHaveBeenCalledWith(
        "https://openrouter.ai/api/v1/models/vendor/a/endpoints",
        expect.objectContaining({
          method: "GET",
          signal: expect.any(AbortSignal),
        })
      )
      const snapshotFile =
        files["packages/catalog-sync/snapshots/llm-openrouter-endpoints.json"]
      expect(snapshotFile).toBeDefined()
      expect(JSON.parse(snapshotFile!)).toEqual({
        endpoints: {
          "vendor/a": [
            {
              provider_name: "Host A",
              pricing: {
                prompt: "0.000001",
                completion: "0.000002",
                input_cache_write: "0.00000125",
              },
              quantization: "bf16",
              status: 0,
            },
          ],
        },
      })
      expect(files[OUTPUT_PATH]).toContain("cacheWriteMultiplier: 1.25")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("keeps previously committed endpoint rows when a refresh fails", async () => {
    const raw = await readFile(
      join(SNAPSHOTS_DIR, "llm-openrouter-endpoints.json"),
      "utf8"
    )
    const committed = JSON.parse(raw) as {
      endpoints: Record<string, Array<{ pricing?: { prompt?: unknown; completion?: unknown } }>>
    }
    const found = Object.entries(committed.endpoints).find(([, rows]) =>
      rows.some(
        row =>
          typeof row.pricing?.prompt === "string" &&
          typeof row.pricing?.completion === "string"
      )
    )
    expect(found, "a priced committed endpoint row").toBeDefined()
    const [id, rows] = found!
    const failedId = "vendor/failed-without-previous"
    const main = {
      data: [
        { id, pricing: { prompt: "0.000001", completion: "0.000002" } },
        { id: failedId, pricing: { prompt: "0.000001", completion: "0.000002" } },
      ],
    }
    const fetchMock = vi.fn(async () => new Response("", { status: 400 }))
    vi.stubGlobal("fetch", fetchMock)
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    try {
      const files = await llmOpenRouterGenerator.generate({
        refresh: true,
        async fetchSource() {
          return main
        },
      })
      const snapshotFile =
        files["packages/catalog-sync/snapshots/llm-openrouter-endpoints.json"]
      expect(snapshotFile).toBeDefined()
      const refreshed = JSON.parse(snapshotFile!) as {
        endpoints: Record<string, unknown[]>
      }
      expect(refreshed.endpoints[id]).toEqual(rows)
      expect(refreshed.endpoints[failedId]).toBeUndefined()
      expect(files[OUTPUT_PATH]).toContain("endpoints: [")
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it("retains committed rows through the built package entry layouts", async () => {
    const raw = await readFile(
      join(SNAPSHOTS_DIR, "llm-openrouter-endpoints.json"),
      "utf8"
    )
    const committed = JSON.parse(raw) as {
      endpoints: Record<string, Array<{ pricing?: { prompt?: unknown; completion?: unknown } }>>
    }
    const found = Object.entries(committed.endpoints).find(([, rows]) =>
      rows.some(
        row =>
          typeof row.pricing?.prompt === "string" &&
          typeof row.pricing?.completion === "string"
      )
    )
    expect(found, "a priced committed endpoint row").toBeDefined()
    const [id, rows] = found!
    const main = {
      data: [
        { id, pricing: { prompt: "0.000001", completion: "0.000002" } },
      ],
    }
    const builtEntries = [
      join(HERE, "..", "..", "dist", "generators", "llm-openrouter.mjs"),
      join(HERE, "..", "..", "dist", "index.mjs"),
    ]
    const fetchMock = vi.fn(async () => new Response("", { status: 400 }))
    vi.stubGlobal("fetch", fetchMock)
    const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    try {
      for (const builtEntry of builtEntries) {
        const mod = (await import(
          /* @vite-ignore */ pathToFileURL(builtEntry).href
        )) as { llmOpenRouterGenerator: typeof llmOpenRouterGenerator }
        const files = await mod.llmOpenRouterGenerator.generate({
          refresh: true,
          async fetchSource() {
            return main
          },
        })
        const snapshotFile =
          files["packages/catalog-sync/snapshots/llm-openrouter-endpoints.json"]
        expect(snapshotFile, builtEntry).toBeDefined()
        const refreshed = JSON.parse(snapshotFile!) as {
          endpoints: Record<string, unknown[]>
        }
        expect(refreshed.endpoints[id], builtEntry).toEqual(rows)
      }
    } finally {
      warn.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it("propagates offline endpoint snapshot read errors", async () => {
    const main = {
      data: [
        { id: "vendor/a", pricing: { prompt: "0.000001", completion: "0.000002" } },
      ],
    }
    const ctx: GeneratorContext = {
      refresh: false,
      async fetchSource(src) {
        if (src.id === "llm-openrouter") return main
        throw new Error('catalog-sync: no committed snapshot for source "llm-openrouter-endpoints"')
      },
    }
    await expect(llmOpenRouterGenerator.generate(ctx)).rejects.toThrow(
      "llm-openrouter-endpoints"
    )
  })

  it("maps a -1 price to variablePricing and never emits a negative price", async () => {
    const main = {
      data: [
        {
          id: "vendor/variable",
          pricing: { prompt: "-1", completion: "-1", input_cache_read: "-1" },
          reasoning: { mandatory: true },
        },
        {
          id: "vendor/reasoning-param",
          pricing: { prompt: "0.000001", completion: "0.000002" },
          supported_parameters: ["reasoning"],
        },
        {
          id: "vendor/plain",
          pricing: { prompt: "0.000001", completion: "0.000002" },
        },
      ],
    }
    const endpoints = {
      endpoints: {
        "vendor/variable": [
          {
            provider_name: "Host A",
            pricing: { prompt: "-1", completion: "-1" },
            status: 0,
          },
        ],
      },
    }
    const ctx: GeneratorContext = {
      refresh: false,
      async fetchSource(src) {
        return src.id === "llm-openrouter" ? main : endpoints
      },
    }
    const files = await llmOpenRouterGenerator.generate(ctx)
    const src = files[OUTPUT_PATH]!

    const variableBlock = entryBlock(src, "vendor/variable")
    expect(variableBlock).toContain("inputPer1M: 0,")
    expect(variableBlock).toContain("outputPer1M: 0,")
    expect(variableBlock).toContain("variablePricing: true,")
    expect(variableBlock).toContain("reasoning: true,")
    expect(variableBlock).not.toContain("cacheReadMultiplier")
    expect(variableBlock).not.toContain("endpoints:")
    expect(entryBlock(src, "vendor/reasoning-param")).toContain("reasoning: true,")
    expect(entryBlock(src, "vendor/plain")).not.toContain("reasoning:")

    expect(src).not.toMatch(/(?:inputPer1M|outputPer1M|cache\w*Multiplier):\s*-/)
  })

  describe("non-token charges", () => {
    /** A minimal generator context over the given /v1/models payload (no endpoints). */
    function chargeCtx(data: unknown[]): GeneratorContext {
      return {
        refresh: false,
        async fetchSource(src) {
          return src.id === "llm-openrouter" ? { data } : { endpoints: {} }
        },
      }
    }

    it("keeps every non-token charge a route bills, with a comparable dollar amount", async () => {
      const files = await llmOpenRouterGenerator.generate(
        chargeCtx([
          {
            id: "vendor/billed-extra",
            pricing: {
              prompt: "0.000003",
              completion: "0.000015",
              // Per-search: a flat $0.01 per call, NOT a per-token rate.
              web_search: "0.01",
              // Per-image and per-audio-token: USD per token of that modality.
              image: "0.0000004",
              audio: "0.00001",
              // Per internal reasoning token.
              internal_reasoning: "0.000002",
              // Flat $0.0001 per request on top of the tokens.
              request: "0.0001",
            },
          },
        ])
      )
      const block = entryBlock(files[OUTPUT_PATH]!, "vendor/billed-extra")

      // One row per non-token key, each carrying the dollar amount.
      expect(block).toContain('surcharges: [')
      expect(block).toContain('{ kind: "web_search_per_request", usd: 0.01 }')
      // A per-token charge keeps its full source precision (below the 6-decimal
      // rate grid), never a rounded `usd: 0`.
      expect(block).toContain('{ kind: "image", usd: 0.0000004 }')
      expect(block).toContain('{ kind: "audio", usd: 0.00001 }')
      expect(block).toContain('{ kind: "internal_reasoning", usd: 0.000002 }')
      expect(block).toContain('{ kind: "per_request", usd: 0.0001 }')
      // Token rates are not charges of their own.
      expect(block).not.toContain('kind: "prompt"')
      expect(block).not.toContain('kind: "completion"')
      expect(block).not.toContain('kind: "input_cache_read"')
    })

    it("records an unknown charge key instead of dropping it", async () => {
      const files = await llmOpenRouterGenerator.generate(
        chargeCtx([
          {
            id: "vendor/new-charge",
            pricing: {
              prompt: "0.000001",
              completion: "0.000002",
              // A key this generator does not model yet: it still bills it.
              some_future_charge: "0.002",
              // A charge with no parseable amount is kept, as unquantified.
              unreadable_charge: "n/a",
            },
          },
        ])
      )
      const block = entryBlock(files[OUTPUT_PATH]!, "vendor/new-charge")

      expect(block).toContain('{ kind: "unknown", key: "some_future_charge", usd: 0.002 }')
      expect(block).toContain('{ kind: "unknown", key: "unreadable_charge" }')
    })

    it("emits no charges field for a route that bills only tokens", async () => {
      const files = await llmOpenRouterGenerator.generate(
        chargeCtx([
          {
            id: "vendor/tokens-only",
            pricing: {
              prompt: "0.000001",
              completion: "0.000002",
              input_cache_read: "0.0000001",
              // Prompt-length tiers are token rates, not extra charges.
              overrides: [{ min_prompt_tokens: 100000, prompt: "0.000004", completion: "0.000008" }],
              // A zero charge is not a charge.
              web_search: "0",
            },
          },
        ])
      )
      const block = entryBlock(files[OUTPUT_PATH]!, "vendor/tokens-only")

      expect(block).not.toContain("surcharges:")
      expect(entryBlock(files[OUTPUT_PATH]!, "vendor/billed-extra")).toBe("")
    })

    it("keeps a route with zero token rates that bills a per-request charge", async () => {
      const files = await llmOpenRouterGenerator.generate(
        chargeCtx([
          {
            id: "vendor/flat-only",
            // No token rate at all, but every call costs $0.1: not a free route.
            pricing: { prompt: "0", completion: "0", request: "0.1" },
          },
          {
            id: "vendor/really-free",
            pricing: { prompt: "0", completion: "0" },
          },
        ])
      )
      const src = files[OUTPUT_PATH]!

      expect(entryBlock(src, "vendor/flat-only")).toContain(
        '{ kind: "per_request", usd: 0.1 }'
      )
      // A route with nothing to bill is still skipped.
      expect(entryBlock(src, "vendor/really-free")).toBe("")
    })

    it("keeps a positive per-token charge below 1e-6 instead of rounding it to zero", async () => {
      const files = await llmOpenRouterGenerator.generate(
        chargeCtx([
          {
            id: "vendor/sub-micro",
            pricing: {
              prompt: "0.000003",
              completion: "0.000015",
              // Per-token charges, well under the file's 6-decimal rate grid.
              image: "0.0000004",
              audio: "0.0000003",
              internal_reasoning: "0.00000005",
            },
          },
        ])
      )
      const block = entryBlock(files[OUTPUT_PATH]!, "vendor/sub-micro")

      expect(block).toContain('{ kind: "audio", usd: 0.0000003 }')
      expect(block).toContain('{ kind: "image", usd: 0.0000004 }')
      expect(block).toContain('{ kind: "internal_reasoning", usd: 0.00000005 }')
      // A billed charge never reads as free, whatever the client's precision.
      expect(block).not.toMatch(/kind: "\w+", usd: 0[,}]/)
    })

    it("treats an inherited object property as an unknown key, not a known kind", async () => {
      const files = await llmOpenRouterGenerator.generate(
        chargeCtx([
          {
            id: "vendor/inherited",
            // A JSON-parsed source key can name an Object.prototype member.
            pricing: JSON.parse(
              '{"prompt":"0.000001","completion":"0.000002","constructor":"0.003","toString":"0.004"}'
            ),
          },
        ])
      )
      const block = entryBlock(files[OUTPUT_PATH]!, "vendor/inherited")

      expect(block).toContain('{ kind: "unknown", key: "constructor", usd: 0.003 }')
      expect(block).toContain('{ kind: "unknown", key: "toString", usd: 0.004 }')
    })

    it("carries charges found in the committed snapshot", async () => {
      const files = await llmOpenRouterGenerator.generate(offlineCtx())
      const src = files[OUTPUT_PATH]!
      const withCharges = (await snapshotRoutes()).filter(route =>
        Object.keys(route.pricing ?? {}).some(key => key === "web_search")
      )
      expect(withCharges.length).toBeGreaterThan(0)
      for (const route of withCharges) {
        expect(entryBlock(src, route.id), route.id).toContain('kind: "web_search_per_request"')
      }
    })

    it("emits nothing the committed catalog file does not already carry", async () => {
      // The committed drop-in is generated from this same offline snapshot, so
      // it must match byte for byte: a missing regenerate is a red test, not a
      // drift found later by the next sync.
      const files = await llmOpenRouterGenerator.generate(offlineCtx())
      const committed = await readFile(
        join(SNAPSHOTS_DIR, "..", "..", "model-catalog", "src", "llm", "openrouter-routes.generated.ts"),
        "utf8"
      )
      expect(files[OUTPUT_PATH]).toBe(committed)
    })
  })

  it("never emits a negative price from the committed snapshot and flags every -1 route", async () => {
    const files = await llmOpenRouterGenerator.generate(offlineCtx())
    const src = files[OUTPUT_PATH]!
    expect(src).not.toMatch(/(?:inputPer1M|outputPer1M|cache\w*Multiplier):\s*-/)

    for (const route of await snapshotRoutes()) {
      if (route.pricing?.prompt === "-1" || route.pricing?.completion === "-1") {
        expect(entryBlock(src, route.id), route.id).toContain("variablePricing: true,")
      }
    }
  })

  it("declares the expected generator metadata", () => {
    expect(llmOpenRouterGenerator.name).toBe("llm:openrouter")
    expect(llmOpenRouterGenerator.modality).toBe("llm")
    expect(llmOpenRouterGenerator.sources[0]?.id).toBe("llm-openrouter")
    expect(llmOpenRouterGenerator.sources[0]?.url).toBe(
      "https://openrouter.ai/api/v1/models"
    )
    // The per-model endpoints fan-out is declared separately, not as a literal
    // source URL that refreshSources would try to GET.
    expect(llmOpenRouterGenerator.sources.map(s => s.id)).toEqual([
      "llm-openrouter",
    ])
    expect(OPENROUTER_ENDPOINTS_SOURCE.id).toBe("llm-openrouter-endpoints")
  })

  it("generates the same bytes whether called directly or through the runner (write=false)", async () => {
    const direct = await llmOpenRouterGenerator.generate(offlineCtx())
    const { files } = await runGenerators([llmOpenRouterGenerator], {
      refresh: false,
      write: false,
    })
    expect(files).toEqual(direct)
  })
})
