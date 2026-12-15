import { describe, it, expect } from "vitest"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { llmOpenRouterGenerator } from "../generators/llm-openrouter.js"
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

interface SnapshotRoute {
  id: string
  pricing?: {
    prompt?: string
    completion?: string
    input_cache_read?: string
    input_cache_write?: string
    input_cache_write_1h?: string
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
  it("emits the drop-in file plus its addedAt ledger", async () => {
    const files = await llmOpenRouterGenerator.generate(offlineCtx())
    expect(Object.keys(files).sort()).toEqual([LEDGER_PATH, OUTPUT_PATH].sort())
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
    const noCacheBlock = entryBlock(src, noCacheRoute!.id)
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

  it("declares the expected generator metadata", () => {
    expect(llmOpenRouterGenerator.name).toBe("llm:openrouter")
    expect(llmOpenRouterGenerator.modality).toBe("llm")
    expect(llmOpenRouterGenerator.sources[0]?.id).toBe("llm-openrouter")
    expect(llmOpenRouterGenerator.sources[0]?.url).toBe(
      "https://openrouter.ai/api/v1/models"
    )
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
