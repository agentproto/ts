/**
 * The persisted projection must be the SAME projection.
 *
 * The first rollup of a process used to re-read every transcript in the window:
 * ~18 GB and ~52 s for a 30-day window on a store with 63 000 agent-cli
 * sessions, because the persisted cache held 10 000 transcripts and a bigger
 * one did not fit its budget (it was then skipped entirely). Two changes make
 * that first call cheap — records stored positionally against a per-entry field
 * list, and a byte budget filled newest-first instead of all-or-nothing — and
 * both are only safe if a cached record is bit-for-bit the record the
 * transcript holds.
 *
 * So these tests pin, against a fixture store:
 *   - the rollup from a warm persisted cache equals the rollup with no cached
 *     transcript at all, and equals an independent reduction of the raw
 *     transcript lines (the source of truth);
 *   - a warm cache reads zero transcript bytes for the sessions it covers;
 *   - a store larger than the budget keeps its most recently read transcripts
 *     and re-reads only what fell out;
 *   - an absent field stays absent through the round-trip (a `0` where the
 *     writer recorded nothing would re-price a window).
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const counters = vi.hoisted(() => ({ bytesByPath: new Map<string, number>() }))

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    open: async (path: Parameters<typeof actual.open>[0], flags?: Parameters<typeof actual.open>[1]) => {
      const handle = await actual.open(path, flags)
      const key = String(path)
      return {
        stat: () => handle.stat(),
        close: () => handle.close(),
        read: async (...args: Parameters<typeof handle.read>) => {
          const result = await (handle.read as (...a: typeof args) => Promise<{ bytesRead: number }>)(...args)
          counters.bytesByPath.set(key, (counters.bytesByPath.get(key) ?? 0) + result.bytesRead)
          return result
        },
      }
    },
  }
})

import {
  flushUsageSnapshotCache,
  readUsageSnapshots,
  resetUsageSnapshotCache,
  setUsageSnapshotCacheMaxBytes,
  usageSnapshotCachePath,
} from "../accounts/usage-snapshot-log.js"
import { collectSessionSnapshots, resetTranscriptSweepCache } from "../accounts/usage-rollup-service.js"
import { rollupUsage, type SessionSnapshots, type UsageSnapshotRecord } from "../accounts/usage-rollup.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import type { SessionDescriptor, SessionsRegistry } from "../sessions/types.js"

const dirs: string[] = []

afterEach(() => {
  setUsageSnapshotCacheMaxBytes(undefined)
  resetUsageSnapshotCache()
  resetTranscriptSweepCache()
  counters.bytesByPath.clear()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeBase(): string {
  const base = mkdtempSync(join(tmpdir(), "usage-rollup-parity-"))
  dirs.push(base)
  return base
}

function bytesFor(path: string): number {
  return counters.bytesByPath.get(path) ?? 0
}

function resetCounters(): void {
  counters.bytesByPath.clear()
}

/** A snapshot line with every field the projection mirrors; `absent` drops the
 *  optional ones so a partial record round-trips as partial. */
function snap(
  ts: string,
  costUsd: number | undefined,
  opts: { source?: string; tokensIn?: number; tokensOut?: number; model?: string; absent?: boolean } = {},
): string {
  return (
    JSON.stringify({
      seq: 1,
      ts,
      kind: "usage_snapshot",
      sessionId: "unused",
      source: opts.source ?? "computed",
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(opts.tokensIn !== undefined ? { tokensIn: opts.tokensIn } : {}),
      ...(opts.tokensOut !== undefined ? { tokensOut: opts.tokensOut } : {}),
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.absent
        ? {}
        : {
            cacheReadTokens: 3,
            cacheWriteTokens: 4,
            reasoningTokens: 5,
            outputIncludesReasoning: true,
            textTokens: 6,
            genWallTokens: 7,
            genWallMs: 8,
            textWallTokens: 9,
            textWallMs: 10,
            reasoningWallTokens: 11,
            reasoningWallMs: 12,
            turns: 13,
            toolCalls: 14,
            durationMs: 15,
            contextSize: 200_000,
            contextUsed: 1_234,
            billing: "subscription",
            paidCostUsd: 0,
          }),
    }) + "\n"
  )
}

function writeSession(base: string, id: string, lines: string[], index?: Record<string, unknown>): string {
  mkdirSync(join(base, id), { recursive: true })
  writeFileSync(
    join(base, id, "index.json"),
    JSON.stringify(index ?? { id, kind: "agent-cli", adapter: "claude-code", startedAt: "2026-12-01T00:00:00.000Z" }),
  )
  const path = sessionEventsPath(id, base)
  writeFileSync(path, lines.join(""))
  return path
}

/** A registry whose live half is empty: every row is a disk-only one, which is
 *  what makes the sweep, the sidecar read and the persisted cache do the work. */
function emptyLiveRegistry(base: string): SessionsRegistry {
  return {
    transcriptBaseDir: base,
    list: () => [] as SessionDescriptor[],
    readUsageSnapshots: (id: string) => readUsageSnapshots(id, base),
  } as unknown as SessionsRegistry
}

function seed(base: string): void {
  writeSession(base, "sess_a", [
    snap("2026-12-19T00:00:00.000Z", 0.5, { tokensIn: 100, tokensOut: 50, model: "model-a" }),
    snap("2026-12-20T00:00:00.000Z", 1.5, { tokensIn: 300, tokensOut: 150, model: "model-a" }),
  ])
  // Unpriced: tokens only, no dollars — the reducer's separate bucket.
  writeSession(base, "sess_b", [
    snap("2026-12-20T06:00:00.000Z", undefined, { source: "no-pricing", tokensIn: 70, tokensOut: 30 }),
    snap("2026-12-21T06:00:00.000Z", undefined, { source: "no-pricing", tokensIn: 90, tokensOut: 40 }),
  ])
  // Every optional counter absent: nothing may come back as 0.
  writeSession(base, "sess_c", [
    snap("2026-12-21T00:00:00.000Z", 0.125, { tokensIn: 10, tokensOut: 20, absent: true, model: "model-b" }),
    snap("2026-12-22T00:00:00.000Z", 0.375, { tokensIn: 30, tokensOut: 40, absent: true, model: "model-b" }),
  ])
  writeSession(base, "sess_d", [snap("2026-12-22T12:00:00.000Z", 2, { tokensIn: 500, tokensOut: 250, model: "model-c" })])
  // Not agent-cli: carries snapshots on disk but spends nothing in the rollup.
  writeSession(base, "sess_e", [snap("2026-12-22T12:00:00.000Z", 9, { tokensIn: 1, tokensOut: 1 })], {
    id: "sess_e",
    kind: "command",
    startedAt: "2026-12-01T00:00:00.000Z",
  })
  // Forgotten: must never spend again.
  writeSession(base, "sess_f", [snap("2026-12-22T12:00:00.000Z", 4, { tokensIn: 2, tokensOut: 2 })])
  writeFileSync(join(base, "sess_f", ".forgotten"), "")
}

/** The raw transcript is the source of truth: reduce the lines the test wrote,
 *  without going through the collector or its cache. */
function rawSnapshots(path: string): UsageSnapshotRecord[] {
  const out: UsageSnapshotRecord[] = []
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.includes("usage_snapshot")) continue
    const parsed = JSON.parse(line) as Record<string, unknown>
    if (parsed.kind !== "usage_snapshot") continue
    const record: Record<string, unknown> = { ts: parsed.ts, source: parsed.source }
    for (const key of [
      "costUsd",
      "tokensIn",
      "tokensOut",
      "cacheReadTokens",
      "cacheWriteTokens",
      "reasoningTokens",
      "outputIncludesReasoning",
      "textTokens",
      "genWallTokens",
      "genWallMs",
      "textWallTokens",
      "textWallMs",
      "reasoningWallTokens",
      "reasoningWallMs",
      "turns",
      "toolCalls",
      "durationMs",
      "contextSize",
      "contextUsed",
      "model",
      "billing",
      "paidCostUsd",
    ]) {
      if (parsed[key] !== undefined) record[key] = parsed[key]
    }
    out.push(record as unknown as UsageSnapshotRecord)
  }
  return out
}

function referenceRollup(base: string, window: string, nowMs: number) {
  const sessions: SessionSnapshots[] = ["sess_a", "sess_b", "sess_c", "sess_d"].map(id => ({
    sessionId: id,
    harness: "claude-code",
    type: "local",
    snapshots: rawSnapshots(sessionEventsPath(id, base)),
  }))
  return rollupUsage(sessions, { window, nowMs })
}

function windowMs(window: string): number {
  const n = Number.parseInt(window, 10)
  return window.endsWith("h") ? n * 3600 * 1000 : n * 24 * 3600 * 1000
}

describe("persisted usage projection parity", () => {
  it("gives identical totals from a warm cache, a cold read, and the raw transcripts", async () => {
    const base = makeBase()
    seed(base)
    const registry = emptyLiveRegistry(base)
    const nowMs = Date.parse("2026-12-23T00:00:00.000Z")

    for (const window of ["24h", "7d", "30d"]) {
      resetUsageSnapshotCache()
      resetTranscriptSweepCache()
      const cold = rollupUsage(await collectSessionSnapshots(registry, { sinceMs: nowMs - windowMs(window) }), {
        window,
        nowMs,
      })

      // Second process: the persisted file is the only thing that survives.
      await flushUsageSnapshotCache()
      resetUsageSnapshotCache()
      resetTranscriptSweepCache()
      resetCounters()
      const warm = rollupUsage(await collectSessionSnapshots(registry, { sinceMs: nowMs - windowMs(window) }), {
        window,
        nowMs,
      })

      expect(warm).toEqual(cold)
      expect(warm).toEqual(referenceRollup(base, window, nowMs))
      expect(warm.total.spentUsd).toBeGreaterThan(0)
      // Every session in the fixture is covered, so the warm read parsed none of
      // their transcripts.
      for (const id of ["sess_a", "sess_b", "sess_c", "sess_d"]) {
        expect(bytesFor(sessionEventsPath(id, base))).toBe(0)
      }
    }
  })

  it("keeps an unreported field absent through the round-trip", async () => {
    const base = makeBase()
    seed(base)
    await readUsageSnapshots("sess_c", base)
    await flushUsageSnapshotCache()

    resetUsageSnapshotCache()
    const [record] = await readUsageSnapshots("sess_c", base)
    expect(record).not.toHaveProperty("cacheReadTokens")
    expect(record).not.toHaveProperty("reasoningTokens")
    expect(record).not.toHaveProperty("contextUsed")
    expect(record).not.toHaveProperty("billing")
    expect(record?.costUsd).toBe(0.125)
    expect(record?.ts).toBe("2026-12-21T00:00:00.000Z")
  })

  it("keeps the most recently read transcripts when the store outgrows the budget", async () => {
    const seedThree = (base: string) => {
      for (const id of ["sess_1", "sess_2", "sess_3"]) {
        writeSession(base, id, [
          snap("2026-12-19T00:00:00.000Z", 1, { tokensIn: 10, tokensOut: 10 }),
          snap("2026-12-20T00:00:00.000Z", 2, { tokensIn: 20, tokensOut: 20 }),
        ])
      }
    }

    // First store: what one entry costs on disk, measured rather than guessed.
    const measured = makeBase()
    seedThree(measured)
    for (const id of ["sess_1", "sess_2", "sess_3"]) await readUsageSnapshots(id, measured)
    await flushUsageSnapshotCache()
    const persisted = JSON.parse(readFileSync(usageSnapshotCachePath(measured), "utf8")) as {
      entries: Record<string, unknown>
    }
    const [newestPath, newestEntry] = Object.entries(persisted.entries).find(([path]) =>
      path.includes("/sess_3/"),
    )!
    const oneEntry = Buffer.byteLength(JSON.stringify(newestPath)) + Buffer.byteLength(JSON.stringify(newestEntry)) + 1

    // Second store, same content, read in LRU order oldest-first under a budget
    // that fits exactly one entry: the newest one is the one that survives.
    resetUsageSnapshotCache()
    const base = makeBase()
    seedThree(base)
    setUsageSnapshotCacheMaxBytes(oneEntry + 40)
    for (const id of ["sess_1", "sess_2", "sess_3"]) await readUsageSnapshots(id, base)
    await flushUsageSnapshotCache()
    const written = JSON.parse(readFileSync(usageSnapshotCachePath(base), "utf8")) as { entries: Record<string, unknown> }
    expect(Object.keys(written.entries).map(path => path.split("/").at(-2))).toEqual(["sess_3"])

    // The dropped transcript is re-read from zero; the kept one is not.
    resetUsageSnapshotCache()
    resetCounters()
    await readUsageSnapshots("sess_3", base)
    expect(bytesFor(sessionEventsPath("sess_3", base))).toBe(0)
    await readUsageSnapshots("sess_1", base)
    expect(bytesFor(sessionEventsPath("sess_1", base))).toBeGreaterThan(0)
  })

  it("picks up a snapshot appended after the cache was written", async () => {
    const base = makeBase()
    const path = writeSession(base, "sess_a", [snap("2026-12-19T00:00:00.000Z", 0.5, { tokensIn: 10, tokensOut: 5 })])
    expect((await readUsageSnapshots("sess_a", base)).map(r => r.costUsd)).toEqual([0.5])
    await flushUsageSnapshotCache()

    appendFileSync(path, snap("2026-12-20T00:00:00.000Z", 1.5, { tokensIn: 30, tokensOut: 15 }), "utf8")
    resetUsageSnapshotCache()
    expect((await readUsageSnapshots("sess_a", base)).map(r => r.costUsd)).toEqual([0.5, 1.5])
  })

  it("keeps the persisted file inside the budget", async () => {
    const base = makeBase()
    for (let i = 0; i < 20; i++) {
      writeSession(base, `sess_${i.toString().padStart(2, "0")}`, [
        snap("2026-12-19T00:00:00.000Z", i, { tokensIn: i, tokensOut: i, model: "model-a" }),
      ])
    }
    for (let i = 0; i < 20; i++) await readUsageSnapshots(`sess_${i.toString().padStart(2, "0")}`, base)
    setUsageSnapshotCacheMaxBytes(2_000)
    await flushUsageSnapshotCache()
    const written = readFileSync(usageSnapshotCachePath(base), "utf8")
    expect(Buffer.byteLength(written)).toBeLessThanOrEqual(2_000)
    expect(Object.keys((JSON.parse(written) as { entries: Record<string, unknown> }).entries).length).toBeGreaterThan(0)
  })
})
