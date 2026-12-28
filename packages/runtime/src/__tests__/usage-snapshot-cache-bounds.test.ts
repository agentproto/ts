/**
 * The incremental `usage_snapshot` cache is an LRU with a fixed cap. Before,
 * it kept one entry per transcript ever read for the daemon's lifetime, and a
 * rollup reads every agent-cli transcript it is not told to skip: 49 112
 * entries, 361 MB on a daemon with 85 000 session dirs (2026-12-21). A
 * persisted cache file is loaded under the same cap, most recently modified
 * transcripts first.
 */
import { afterEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  flushUsageSnapshotCache,
  readUsageSnapshots,
  resetUsageSnapshotCache,
  setUsageSnapshotCacheMaxEntries,
  USAGE_SNAPSHOT_CACHE_MAX_ENTRIES,
  usageSnapshotCachePath,
  usageSnapshotCacheStats,
} from "../accounts/usage-snapshot-log.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"

const dirs: string[] = []

afterEach(() => {
  setUsageSnapshotCacheMaxEntries?.(undefined)
  resetUsageSnapshotCache()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function snapLine(costUsd: number): string {
  return JSON.stringify({ seq: 1, ts: "2026-12-21T10:00:00.000Z", kind: "usage_snapshot", sessionId: "s", costUsd, source: "computed" }) + "\n"
}

function makeBase(): string {
  const base = mkdtempSync(join(tmpdir(), "usage-snapshot-bounds-"))
  dirs.push(base)
  return base
}

function writeTranscript(base: string, id: string, costUsd: number, mtimeSec?: number): void {
  mkdirSync(join(base, id), { recursive: true })
  const path = sessionEventsPath(id, base)
  writeFileSync(path, snapLine(costUsd))
  if (mtimeSec !== undefined) utimesSync(path, mtimeSec, mtimeSec)
}

async function persistedIds(base: string): Promise<string[]> {
  await flushUsageSnapshotCache()
  const file = JSON.parse(readFileSync(usageSnapshotCachePath(base), "utf8")) as { entries: Record<string, unknown> }
  return Object.keys(file.entries).map(path => path.split("/").at(-2)!).sort()
}

describe("usage snapshot cache bounds", () => {
  it("holds every transcript of a store smaller than the default cap", async () => {
    resetUsageSnapshotCache()
    const base = makeBase()
    // The default cap has to sit above a real store's session count: it is a
    // guard on per-entry overhead, and the byte budget of the persisted file is
    // what really bounds the cache (see `MAX_PERSISTED_CACHE_BYTES`).
    const sessions = 10_025
    expect(sessions).toBeLessThan(USAGE_SNAPSHOT_CACHE_MAX_ENTRIES)
    for (let i = 0; i < sessions; i++) writeTranscript(base, `s${i}`, i)
    for (let i = 0; i < sessions; i++) {
      expect(await readUsageSnapshots(`s${i}`, base)).toHaveLength(1)
    }
    expect(usageSnapshotCacheStats().entries).toBe(sessions)
    expect(await persistedIds(base)).toHaveLength(sessions)
  }, 60_000)

  it("evicts the least recently read transcript, not the least recently inserted", async () => {
    resetUsageSnapshotCache()
    setUsageSnapshotCacheMaxEntries(3)
    const base = makeBase()
    for (const id of ["a", "b", "c", "d"]) writeTranscript(base, id, 1)
    for (const id of ["a", "b", "c", "a", "d"]) await readUsageSnapshots(id, base)
    expect(usageSnapshotCacheStats().entries).toBe(3)
    expect(await persistedIds(base)).toEqual(["a", "c", "d"])
    // An evicted transcript is simply read again from zero.
    expect(await readUsageSnapshots("b", base)).toEqual([expect.objectContaining({ costUsd: 1 })])
  })

  it("loads only the most recently modified persisted entries under the cap", async () => {
    resetUsageSnapshotCache()
    const base = makeBase()
    const ids = ["old1", "old2", "new1", "new2", "new3"]
    const mtimes = [1_700_000_000, 1_700_000_100, 1_800_000_000, 1_800_000_100, 1_800_000_200]
    ids.forEach((id, i) => writeTranscript(base, id, i, mtimes[i]))
    for (const id of ids) await readUsageSnapshots(id, base)
    expect(await persistedIds(base)).toEqual([...ids].sort())

    resetUsageSnapshotCache()
    setUsageSnapshotCacheMaxEntries(3)
    // The first read of a fresh process loads the persisted file.
    await readUsageSnapshots("new3", base)
    expect(usageSnapshotCacheStats().entries).toBe(3)
    expect(await persistedIds(base)).toEqual(["new1", "new2", "new3"])
  })
})
