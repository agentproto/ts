/**
 * Coverage for the per-generation half of usage accounting: the median / p90
 * distribution an adapter's own generation rows turn into, and the durable
 * `usage_generation` records those rows are read back from.
 *
 * The rules under test are the ones the cumulative block already follows: a
 * boundary nobody measured is omitted, never treated as a 0-width generation,
 * and a rate no generation reported is left out rather than shown as 0.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { generationSpeedStats, type GenerationUsage } from "../accounts/usage.js"
import { parseUsageGenerations, readUsageGenerations } from "../accounts/usage-generation-log.js"

/** One generation with the boundaries the stats read. */
const gen = (over: Partial<GenerationUsage>): GenerationUsage => ({ id: "g", ...over })

describe("generationSpeedStats", () => {
  it("reports the median and the nearest-rank p90 of the per-generation rates", () => {
    // Output rates: 1000/2000*1000 = 500, 500, 500, 250, 100 tok/s.
    const generations = [
      gen({ id: "a", tokensOut: 100, startedAtMs: 0, finishedAtMs: 200 }),
      gen({ id: "b", tokensOut: 100, startedAtMs: 0, finishedAtMs: 200 }),
      gen({ id: "c", tokensOut: 100, startedAtMs: 0, finishedAtMs: 200 }),
      gen({ id: "d", tokensOut: 50, startedAtMs: 0, finishedAtMs: 200 }),
      gen({ id: "e", tokensOut: 20, startedAtMs: 0, finishedAtMs: 200 }),
    ]
    const stats = generationSpeedStats(generations)
    expect(stats?.generations).toBe(5)
    expect(stats?.outputTokensPerSecMedian).toBe(500)
    // Nearest rank at 5 values: ceil(4.5) = 5 → the largest, 500.
    expect(stats?.outputTokensPerSecP90).toBe(500)
  })

  it("averages the two middle values for an even count, and p90 is not interpolated", () => {
    // 100, 200, 300, 400 tok/s.
    const generations = [
      gen({ id: "a", tokensOut: 10, startedAtMs: 0, finishedAtMs: 100 }),
      gen({ id: "b", tokensOut: 20, startedAtMs: 0, finishedAtMs: 100 }),
      gen({ id: "c", tokensOut: 30, startedAtMs: 0, finishedAtMs: 100 }),
      gen({ id: "d", tokensOut: 40, startedAtMs: 0, finishedAtMs: 100 }),
    ]
    const stats = generationSpeedStats(generations)
    expect(stats?.outputTokensPerSecMedian).toBe(250)
    // ceil(3.6) = 4 → 400, not an interpolated 370.
    expect(stats?.outputTokensPerSecP90).toBe(400)
  })

  it("times text and reasoning from their own chunk boundaries, with the visible split", () => {
    const generations = [
      gen({
        id: "a",
        tokensOut: 100,
        reasoningTokens: 40,
        outputIncludesReasoning: true,
        firstTextAtMs: 10_000,
        lastTextAtMs: 11_000,
        firstReasoningAtMs: 9_000,
        lastReasoningAtMs: 9_500,
      }),
    ]
    const stats = generationSpeedStats(generations)
    // 60 visible tokens over 1 000 ms of text.
    expect(stats?.textTokensPerSecMedian).toBe(60)
    // 40 reasoning tokens over 500 ms.
    expect(stats?.reasoningTokensPerSecMedian).toBe(80)
  })

  it("omits a rate no generation measured, and invents no zero", () => {
    // No completion boundaries at all: nothing to divide.
    const stats = generationSpeedStats([gen({ id: "a", tokensOut: 100 })])
    expect(stats).toEqual({ generations: 1 })
    expect(stats?.outputTokensPerSecMedian).toBeUndefined()
  })

  it("refuses a split that claims more reasoning than output, and a zero-width generation", () => {
    const stats = generationSpeedStats([
      gen({
        id: "a",
        tokensOut: 10,
        reasoningTokens: 40,
        outputIncludesReasoning: true,
        firstTextAtMs: 0,
        lastTextAtMs: 100,
      }),
      gen({ id: "b", tokensOut: 100, startedAtMs: 5, finishedAtMs: 5 }),
    ])
    expect(stats).toEqual({ generations: 2 })
  })

  it("is undefined with no generations at all", () => {
    expect(generationSpeedStats(undefined)).toBeUndefined()
    expect(generationSpeedStats([])).toBeUndefined()
  })
})

const line = (over: Record<string, unknown>): string =>
  JSON.stringify({ kind: "usage_generation", sessionId: "sess_x", ...over })

describe("parseUsageGenerations", () => {
  it("keeps only generation records, deduped by id with the last row winning", () => {
    const text = [
      line({ id: "g1", tokensOut: 10, startedAtMs: 0, finishedAtMs: 100 }),
      JSON.stringify({ kind: "usage_snapshot", sessionId: "sess_x", tokensOut: 999 }),
      JSON.stringify({ kind: "text-delta", sessionId: "sess_x", text: "hi" }),
      line({ id: "g2", tokensOut: 20, startedAtMs: 0, finishedAtMs: 100 }),
      // A re-reported g1, now with its finished boundary filled in.
      line({ id: "g1", tokensOut: 10, startedAtMs: 0, finishedAtMs: 200 }),
      "{not json",
      line({ tokensOut: 5 }),
    ].join("\n")
    expect(parseUsageGenerations(text)).toEqual([
      { id: "g1", tokensOut: 10, startedAtMs: 0, finishedAtMs: 200 },
      { id: "g2", tokensOut: 20, startedAtMs: 0, finishedAtMs: 100 },
    ])
  })
})

describe("readUsageGenerations", () => {
  let base: string

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "usage-generations-"))
  })

  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  it("reads a session's own transcript, and returns [] when there is none", async () => {
    expect(await readUsageGenerations("sess_none", base)).toEqual([])
    mkdirSync(join(base, "sess_a"), { recursive: true })
    writeFileSync(
      join(base, "sess_a", "events.jsonl"),
      `${line({ id: "g1", tokensOut: 10, startedAtMs: 0, finishedAtMs: 100 })}\n`,
    )
    expect(await readUsageGenerations("sess_a", base)).toEqual([
      { id: "g1", tokensOut: 10, startedAtMs: 0, finishedAtMs: 100 },
    ])
    // A different session's transcript is not read.
    expect(await readUsageGenerations("sess_other", base)).toEqual([])
  })

  it("ignores a torn final line and reads it once it is complete", async () => {
    mkdirSync(join(base, "sess_b"), { recursive: true })
    const path = join(base, "sess_b", "events.jsonl")
    const record = line({ id: "g1", tokensOut: 10, startedAtMs: 0, finishedAtMs: 100 })
    writeFileSync(path, record.slice(0, 30))
    expect(await readUsageGenerations("sess_b", base)).toEqual([])
    writeFileSync(path, `${record}\n`)
    expect(await readUsageGenerations("sess_b", base)).toEqual([
      { id: "g1", tokensOut: 10, startedAtMs: 0, finishedAtMs: 100 },
    ])
  })
})
