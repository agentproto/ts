/** The usage snapshot cache frees its parsed entries once idle, without losing any. */
import { afterEach, describe, expect, it } from "vitest"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  readUsageSnapshots,
  resetUsageSnapshotCache,
  setUsageSnapshotCacheIdleMs,
  usageSnapshotCachePath,
  usageSnapshotCacheStats,
} from "../accounts/usage-snapshot-log.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"

const dirs: string[] = []
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

const line = (n: number) =>
  JSON.stringify({ seq: n, ts: `2026-12-29T00:00:${String(n).padStart(2, "0")}.000Z`, kind: "usage_snapshot", sessionId: "s", costUsd: n, tokensIn: 10, tokensOut: 5, source: "computed" }) + "\n"

function setup(sessions: number): string {
  const dir = mkdtempSync(join(tmpdir(), "usage-snapshot-idle-"))
  dirs.push(dir)
  for (let i = 0; i < sessions; i++) {
    mkdirSync(join(dir, `sess_${i}`), { recursive: true })
    writeFileSync(sessionEventsPath(`sess_${i}`, dir), line(1) + line(2))
  }
  return dir
}

afterEach(() => {
  setUsageSnapshotCacheIdleMs()
  resetUsageSnapshotCache()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe("usage snapshot cache idle release", () => {
  it("holds no entry once idle, keeps the persisted file, and returns the same records after", async () => {
    setUsageSnapshotCacheIdleMs(20)
    const dir = setup(3)
    const before = await Promise.all([0, 1, 2].map(i => readUsageSnapshots(`sess_${i}`, dir)))
    expect(usageSnapshotCacheStats().entries).toBe(3)
    await sleep(300)
    expect(usageSnapshotCacheStats()).toEqual({ entries: 0, records: 0, bufferBytes: 0 })
    const persisted = readFileSync(usageSnapshotCachePath(dir), "utf8")
    expect(persisted).toContain("sess_2")
    const after = await Promise.all([0, 1, 2].map(i => readUsageSnapshots(`sess_${i}`, dir)))
    expect(after).toEqual(before)
    expect(readFileSync(usageSnapshotCachePath(dir), "utf8")).toBe(persisted)
  })

  it("picks up lines appended while the cache was released", async () => {
    setUsageSnapshotCacheIdleMs(20)
    const dir = setup(1)
    expect(await readUsageSnapshots("sess_0", dir)).toHaveLength(2)
    await sleep(300)
    expect(usageSnapshotCacheStats().entries).toBe(0)
    appendFileSync(sessionEventsPath("sess_0", dir), line(3))
    expect((await readUsageSnapshots("sess_0", dir)).map(r => r.costUsd)).toEqual([1, 2, 3])
  })

  it("does not release while a read is in flight, and never writes an empty cache back", async () => {
    setUsageSnapshotCacheIdleMs(5)
    const dir = setup(40)
    const reads = Promise.all(Array.from({ length: 40 }, (_, i) => readUsageSnapshots(`sess_${i}`, dir)))
    await sleep(15)
    const rows = await reads
    expect(rows.every(r => r.length === 2)).toBe(true)
    await sleep(400)
    expect(usageSnapshotCacheStats().entries).toBe(0)
    const persisted = JSON.parse(readFileSync(usageSnapshotCachePath(dir), "utf8")) as { entries: Record<string, unknown> }
    expect(Object.keys(persisted.entries)).toHaveLength(40)
  })

  it("keeps the entries when a read starts during the release flush", async () => {
    setUsageSnapshotCacheIdleMs(5)
    const dir = setup(2)
    await readUsageSnapshots("sess_0", dir)
    await sleep(6)
    await readUsageSnapshots("sess_1", dir)
    expect(usageSnapshotCacheStats().entries).toBeGreaterThanOrEqual(1)
    await sleep(400)
    const again = await readUsageSnapshots("sess_0", dir)
    expect(again).toHaveLength(2)
    const persisted = JSON.parse(readFileSync(usageSnapshotCachePath(dir), "utf8")) as { entries: Record<string, unknown> }
    expect(Object.keys(persisted.entries).sort()).toEqual([sessionEventsPath("sess_0", dir), sessionEventsPath("sess_1", dir)].sort())
  })
})
