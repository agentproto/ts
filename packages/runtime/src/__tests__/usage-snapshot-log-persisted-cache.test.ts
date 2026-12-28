/**
 * Persisted incremental `usage_snapshot` cache.
 *
 * The incremental projection used to live only in module memory, so the first
 * rollup after a daemon restart re-streamed every unchanged transcript. The
 * cache is now persisted (versioned, atomic) under the transcript base dir and
 * validated against each file's live stat/sample before reuse.
 *
 * These tests count actual `read` bytes through a wrapped file handle, so the
 * cold-process bound pins "a fresh memory cache with a persisted cache reads
 * zero transcript bytes", not a wall-clock threshold. The rest pin
 * invalidation and functional non-regression: truncation, same-size rewrite,
 * replaced/larger rewrite, deletion, malformed input, cache corruption/version
 * change, concurrency, and the rollup output staying identical.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const counters = vi.hoisted(() => ({
  bytesByPath: new Map<string, number>(),
  readsByPath: new Map<string, number>(),
}))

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
          counters.readsByPath.set(key, (counters.readsByPath.get(key) ?? 0) + 1)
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
  USAGE_SNAPSHOT_CACHE_FILE,
  usageSnapshotCachePath,
} from "../accounts/usage-snapshot-log.js"
import { collectSessionSnapshots } from "../accounts/usage-rollup-service.js"
import { rollupUsage, type UsageSnapshotRecord } from "../accounts/usage-rollup.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import type { SessionsRegistry } from "../sessions/types.js"

const dirs: string[] = []

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "usage-snapshot-persisted-"))
  dirs.push(dir)
  return dir
}

function writeFileFor(sessionId: string, baseDir: string, content: string | Buffer): string {
  mkdirSync(join(baseDir, sessionId), { recursive: true })
  const path = sessionEventsPath(sessionId, baseDir)
  writeFileSync(path, content)
  return path
}

function snapLine(ts: string, costUsd: number, source = "computed"): string {
  return (
    JSON.stringify({
      seq: 1,
      ts,
      kind: "usage_snapshot",
      sessionId: "s",
      costUsd,
      tokensIn: 10,
      tokensOut: 5,
      source,
    }) + "\n"
  )
}

function richSnapLine(ts: string, costUsd: number): string {
  return (
    JSON.stringify({
      seq: 2,
      ts,
      kind: "usage_snapshot",
      sessionId: "rich",
      costUsd,
      tokensIn: 100,
      tokensOut: 20,
      cacheReadTokens: 700,
      cacheWriteTokens: 30,
      reasoningTokens: 9,
      model: "some-model",
      billing: "api-key",
      paidCostUsd: costUsd,
      source: "computed",
    }) + "\n"
  )
}

function fillerLines(count: number, marker = "x"): string {
  let out = ""
  for (let i = 0; i < count; i++) {
    out += JSON.stringify({ seq: i, ts: "2026-12-19T00:00:00.000Z", kind: "event", output: marker.repeat(120) }) + "\n"
  }
  return out
}

function resetCounters(): void {
  counters.bytesByPath.clear()
  counters.readsByPath.clear()
}

function bytesFor(path: string): number {
  return counters.bytesByPath.get(path) ?? 0
}

function totalBytes(): number {
  return [...counters.bytesByPath.values()].reduce((a, b) => a + b, 0)
}

function transcriptBytesForFiles(paths: string[]): number {
  return paths.reduce((sum, p) => sum + bytesFor(p), 0)
}

function makeRegistry(rows: Array<{ id: string; kind?: string; profileRef?: string }>, baseDir: string): SessionsRegistry {
  return {
    list: () =>
      rows.map(r => ({
        id: r.id,
        kind: r.kind ?? "agent-cli",
        ...(r.profileRef ? { accessProfile: { profileRef: r.profileRef } } : {}),
      })),
    readUsageSnapshots: async (id: string) => readUsageSnapshots(id, baseDir),
    transcriptBaseDir: baseDir,
  } as unknown as SessionsRegistry
}

function seedSessions(baseDir: string, n: number): { rows: Array<{ id: string }>; paths: string[] } {
  const rows: Array<{ id: string }> = []
  const paths: string[] = []
  for (let i = 0; i < n; i++) {
    const id = `sess_${i}`
    rows.push({ id })
    paths.push(
      writeFileFor(
        id,
        baseDir,
        fillerLines(200) +
          snapLine("2026-12-19T00:30:00.000Z", 0.01) +
          snapLine("2026-12-19T01:00:00.000Z", 0.02),
      ),
    )
  }
  return { rows, paths }
}

describe("persisted incremental usage_snapshot cache", () => {
  beforeEach(() => {
    resetUsageSnapshotCache()
    resetCounters()
  })

  afterEach(() => {
    resetUsageSnapshotCache()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it("a fresh memory cache with a persisted cache reads zero transcript bytes and the same rollup", async () => {
    const baseDir = tmpDir()
    const { rows, paths } = seedSessions(baseDir, 12)
    const registry = makeRegistry(rows, baseDir)

    const first = await collectSessionSnapshots(registry)
    expect(first).toHaveLength(12)
    expect(first.every(s => s.snapshots.length === 2)).toBe(true)
    expect(existsSync(usageSnapshotCachePath(baseDir))).toBe(true)
    expect(existsSync(join(baseDir, USAGE_SNAPSHOT_CACHE_FILE))).toBe(true)
    expect(transcriptBytesForFiles(paths)).toBeGreaterThan(0)

    // New process shape: forget every in-memory entry, keep the persisted file.
    resetUsageSnapshotCache()
    resetCounters()
    const second = await collectSessionSnapshots(registry)

    expect(second).toEqual(first)
    // Bound: an unchanged transcript is one stat only; none is re-read.
    expect(transcriptBytesForFiles(paths)).toBe(0)
    expect(totalBytes()).toBe(0)

    const nowMs = Date.parse("2026-12-20T00:00:00.000Z")
    for (const window of ["24h", "7d"]) {
      expect(rollupUsage(second, { window, nowMs })).toEqual(rollupUsage(first, { window, nowMs }))
    }
  })

  it("after a cold reload, appending reads only the tail plus the small prefix sample", async () => {
    const baseDir = tmpDir()
    const { rows, paths } = seedSessions(baseDir, 6)
    const registry = makeRegistry(rows, baseDir)
    const first = await collectSessionSnapshots(registry)
    expect(first).toHaveLength(6)

    const changed = paths[3]!
    const tail = snapLine("2026-12-19T02:00:00.000Z", 0.25)
    appendFileSync(changed, tail, "utf8")

    resetUsageSnapshotCache()
    resetCounters()
    const second = await collectSessionSnapshots(registry)
    expect(second.find(s => s.sessionId === "sess_3")?.snapshots.map(r => r.costUsd)).toEqual([0.01, 0.02, 0.25])
    expect(second.find(s => s.sessionId === "sess_0")?.snapshots).toHaveLength(2)
    expect(bytesFor(changed)).toBeLessThanOrEqual(Buffer.byteLength(tail) + 128)
    expect(bytesFor(changed)).toBeGreaterThanOrEqual(Buffer.byteLength(tail))
    for (const path of paths) {
      if (path !== changed) expect(bytesFor(path)).toBe(0)
    }
  })

  it("preserves every optional snapshot field and the pending unterminated line across a cold reload", async () => {
    const baseDir = tmpDir()
    const unterminated = richSnapLine("2026-12-19T01:00:00.000Z", 0.3).trimEnd()
    const path = writeFileFor("sess_rich", baseDir, fillerLines(20) + unterminated)
    const registry = makeRegistry([{ id: "sess_rich" }], baseDir)

    const first = await collectSessionSnapshots(registry)
    const expected: UsageSnapshotRecord[] = [
      {
        ts: "2026-12-19T01:00:00.000Z",
        costUsd: 0.3,
        tokensIn: 100,
        tokensOut: 20,
        cacheReadTokens: 700,
        cacheWriteTokens: 30,
        reasoningTokens: 9,
        model: "some-model",
        billing: "api-key",
        paidCostUsd: 0.3,
        source: "computed",
      },
    ]
    expect(first[0]?.snapshots).toEqual(expected)

    resetUsageSnapshotCache()
    resetCounters()
    const second = await collectSessionSnapshots(registry)
    expect(second).toEqual(first)
    // The unterminated trailing line came back from the persisted pending
    // buffer, so no byte of the transcript is re-read and nothing is doubled.
    expect(bytesFor(path)).toBe(0)

    const tail = "\n" + snapLine("2026-12-19T02:00:00.000Z", 0.4)
    appendFileSync(path, tail, "utf8")
    resetUsageSnapshotCache()
    resetCounters()
    const third = await collectSessionSnapshots(registry)
    expect(third[0]?.snapshots.map(r => r.costUsd)).toEqual([0.3, 0.4])
  })

  it("invalidates on truncation, same-size rewrite and a larger in-place replacement", async () => {
    const baseDir = tmpDir()
    const original = fillerLines(50, "a") + snapLine("2026-12-19T01:00:00.000Z", 0.1)
    const path = writeFileFor("sess_inval", baseDir, original)
    const registry = makeRegistry([{ id: "sess_inval" }], baseDir)
    expect((await collectSessionSnapshots(registry))[0]?.snapshots.map(r => r.costUsd)).toEqual([0.1])

    // Truncation: cached offset is past EOF.
    const shorter =
      fillerLines(10, "b") +
      JSON.stringify({ kind: "usage_snapshot", ts: "2026-12-19T03:00:00.000Z", source: "computed", costUsd: 0.3 }) +
      "\n"
    writeFileSync(path, shorter, "utf8")
    resetUsageSnapshotCache()
    expect((await collectSessionSnapshots(registry))[0]?.snapshots.map(r => r.costUsd)).toEqual([0.3])

    // Same byte length, different value, newer mtime (and ctime).
    const sameLength = shorter.replace("0.3", "0.4")
    expect(Buffer.byteLength(sameLength)).toBe(Buffer.byteLength(shorter))
    writeFileSync(path, sameLength, "utf8")
    const future = new Date(Date.now() + 10_000)
    utimesSync(path, future, future)
    resetUsageSnapshotCache()
    expect((await collectSessionSnapshots(registry))[0]?.snapshots.map(r => r.costUsd)).toEqual([0.4])

    // In-place rewrite keeping the inode but growing past the cached offset:
    // only the sampled prefix check can tell it apart from an append.
    const bigger =
      fillerLines(120, "z") +
      JSON.stringify({ kind: "usage_snapshot", ts: "2026-12-19T04:00:00.000Z", source: "computed", costUsd: 0.7 }) +
      "\n"
    expect(Buffer.byteLength(bigger)).toBeGreaterThan(Buffer.byteLength(sameLength))
    writeFileSync(path, bigger, "utf8")
    resetUsageSnapshotCache()
    resetCounters()
    const replaced = await collectSessionSnapshots(registry)
    expect(replaced[0]?.snapshots.map(r => r.costUsd)).toEqual([0.7])
    // A full re-read happened (not just the appended tail beyond the old size).
    expect(bytesFor(path)).toBeGreaterThanOrEqual(Buffer.byteLength(bigger))
  })

  it("invalidates when a transcript is deleted and then recreated", async () => {
    const baseDir = tmpDir()
    const path = writeFileFor(
      "sess_recreate",
      baseDir,
      fillerLines(30) + snapLine("2026-12-19T01:00:00.000Z", 0.1),
    )
    const registry = makeRegistry([{ id: "sess_recreate" }], baseDir)
    expect((await collectSessionSnapshots(registry))[0]?.snapshots.map(r => r.costUsd)).toEqual([0.1])

    unlinkSync(path)
    resetUsageSnapshotCache()
    expect(await collectSessionSnapshots(registry)).toEqual([])

    const recreated =
      fillerLines(80, "q") + snapLine("2026-12-19T05:00:00.000Z", 0.9)
    writeFileFor("sess_recreate", baseDir, recreated)
    resetUsageSnapshotCache()
    const after = await collectSessionSnapshots(registry)
    expect(after[0]?.snapshots.map(r => r.costUsd)).toEqual([0.9])
  })

  it("skips a malformed transcript line without poisoning or double-counting the cached projection", async () => {
    const baseDir = tmpDir()
    const content =
      fillerLines(30) +
      snapLine("2026-12-19T01:00:00.000Z", 0.1) +
      "{not valid json\n" +
      snapLine("2026-12-19T02:00:00.000Z", 0.2)
    const path = writeFileFor("sess_bad_line", baseDir, content)
    const registry = makeRegistry([{ id: "sess_bad_line" }], baseDir)

    expect((await collectSessionSnapshots(registry))[0]?.snapshots.map(r => r.costUsd)).toEqual([0.1, 0.2])
    resetUsageSnapshotCache()
    resetCounters()
    expect((await collectSessionSnapshots(registry))[0]?.snapshots.map(r => r.costUsd)).toEqual([0.1, 0.2])
    expect(bytesFor(path)).toBe(0)

    appendFileSync(path, snapLine("2026-12-19T03:00:00.000Z", 0.3), "utf8")
    resetUsageSnapshotCache()
    expect((await collectSessionSnapshots(registry))[0]?.snapshots.map(r => r.costUsd)).toEqual([0.1, 0.2, 0.3])
  })

  it.each([
    ["invalid JSON", () => "{ definitely not json"],
    ["unknown version", (file: string) => {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
      parsed.version = 999
      return JSON.stringify(parsed)
    }],
    ["corrupted record", (file: string) => {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        version: number
        entries: Record<string, { fields: string[]; rows: unknown[][] }>
      }
      const firstEntry = Object.values(parsed.entries)[0]!
      // A row with a `ts` the projection rejects: the whole entry is condemned.
      firstEntry.rows[0]![firstEntry.fields.indexOf("ts")] = 42
      return JSON.stringify(parsed)
    }],
  ])("falls back to a full read when the persisted cache has %s", async (_label, corrupt) => {
    const baseDir = tmpDir()
    const content = fillerLines(40) + snapLine("2026-12-19T01:00:00.000Z", 0.1)
    const path = writeFileFor("sess_corrupt", baseDir, content)
    const registry = makeRegistry([{ id: "sess_corrupt" }], baseDir)
    expect((await collectSessionSnapshots(registry))[0]?.snapshots.map(r => r.costUsd)).toEqual([0.1])

    const cacheFile = usageSnapshotCachePath(baseDir)
    const transformed = corrupt(cacheFile)
    writeFileSync(cacheFile, transformed, "utf8")

    resetUsageSnapshotCache()
    resetCounters()
    const after = await collectSessionSnapshots(registry)
    expect(after[0]?.snapshots.map(r => r.costUsd)).toEqual([0.1])
    expect(bytesFor(path)).toBeGreaterThanOrEqual(Buffer.byteLength(content))
  })

  it("concurrent rollups on a cold memory cache do not double-count an appended snapshot", async () => {
    const baseDir = tmpDir()
    const { rows, paths } = seedSessions(baseDir, 8)
    const registry = makeRegistry(rows, baseDir)
    await collectSessionSnapshots(registry)

    const tail = snapLine("2026-12-19T02:00:00.000Z", 0.33)
    appendFileSync(paths[2]!, tail, "utf8")
    resetUsageSnapshotCache()

    const [a, b] = await Promise.all([collectSessionSnapshots(registry), collectSessionSnapshots(registry)])
    for (const result of [a, b]) {
      expect(result).toHaveLength(8)
      expect(result.find(s => s.sessionId === "sess_2")?.snapshots.map(r => r.costUsd)).toEqual([0.01, 0.02, 0.33])
      expect(result.every(s => s.snapshots.length === (s.sessionId === "sess_2" ? 3 : 2))).toBe(true)
    }
  })

  it("keeps onlyIds/profileRef filtering and rich projections after a cold reload", async () => {
    const baseDir = tmpDir()
    const rows = [
      { id: "sess_a", profileRef: "p1" },
      { id: "sess_b", profileRef: "p2" },
    ]
    for (const row of rows) {
      writeFileFor(
        row.id,
        baseDir,
        fillerLines(25) + richSnapLine("2026-12-19T01:00:00.000Z", row.id === "sess_a" ? 0.2 : 0.4),
      )
    }
    const registry = makeRegistry(rows, baseDir)
    await collectSessionSnapshots(registry)
    resetUsageSnapshotCache()

    const byId = await collectSessionSnapshots(registry, { onlyIds: new Set(["sess_a"]) })
    expect(byId.map(s => s.sessionId)).toEqual(["sess_a"])
    expect(byId[0]?.snapshots[0]?.cacheReadTokens).toBe(700)

    const byProfile = await collectSessionSnapshots(registry, { profileRef: "p2" })
    expect(byProfile.map(s => s.sessionId)).toEqual(["sess_b"])
    expect(byProfile[0]?.snapshots[0]?.costUsd).toBe(0.4)
    expect(byProfile[0]?.profileRef).toBe("p2")
  })

  it("flushes a direct readUsageSnapshots projection for the next process", async () => {
    const baseDir = tmpDir()
    const path = writeFileFor(
      "sess_direct",
      baseDir,
      fillerLines(50) + snapLine("2026-12-19T01:00:00.000Z", 0.1),
    )
    expect(await readUsageSnapshots("sess_direct", baseDir)).toHaveLength(1)
    await flushUsageSnapshotCache()
    expect(existsSync(usageSnapshotCachePath(baseDir))).toBe(true)

    resetUsageSnapshotCache()
    resetCounters()
    expect(await readUsageSnapshots("sess_direct", baseDir)).toHaveLength(1)
    expect(bytesFor(path)).toBe(0)
  })
})
