/**
 * Incremental reads of the durable `usage_snapshot` log.
 *
 * A daemon transcript is mostly conversation/tool output; snapshots are a few
 * lines appended over the session's life. The rollup used to re-stream every
 * agent-cli transcript on every call, so a busy store cost tens of seconds per
 * rollup and timed out. The reader now keeps each session's projected
 * snapshots + consumed byte offset in memory and reads only the appended tail.
 *
 * These tests count actual `read` bytes through a wrapped file handle, so they
 * pin "no full re-read after warm-up" rather than a wall-clock threshold.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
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

import { readUsageSnapshots, resetUsageSnapshotCache } from "../accounts/usage-snapshot-log.js"
import { collectSessionSnapshots } from "../accounts/usage-rollup-service.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import type { SessionsRegistry } from "../sessions/types.js"

const dirs: string[] = []

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "usage-snapshot-incremental-"))
  dirs.push(dir)
  return dir
}

function writeFileFor(sessionId: string, baseDir: string, content: string): string {
  mkdirSync(join(baseDir, sessionId), { recursive: true })
  const path = sessionEventsPath(sessionId, baseDir)
  writeFileSync(path, content, "utf8")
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

function fillerLines(count: number): string {
  let out = ""
  for (let i = 0; i < count; i++) {
    out += JSON.stringify({ seq: i, ts: "2026-12-19T00:00:00.000Z", kind: "event", output: "x".repeat(120) }) + "\n"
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

function readsFor(path: string): number {
  return counters.readsByPath.get(path) ?? 0
}

describe("incremental usage_snapshot reads", () => {
  beforeEach(() => {
    resetUsageSnapshotCache()
    resetCounters()
  })

  afterEach(() => {
    resetUsageSnapshotCache()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it("does not re-read an unchanged transcript after the first read", async () => {
    const baseDir = tmpDir()
    const path = writeFileFor(
      "sess_warm",
      baseDir,
      fillerLines(1200) + snapLine("2026-12-19T01:00:00.000Z", 0.1),
    )

    const first = await readUsageSnapshots("sess_warm", baseDir)
    expect(first.map(r => r.costUsd)).toEqual([0.1])
    expect(bytesFor(path)).toBe(Buffer.byteLength(await (await import("node:fs/promises")).readFile(path)))

    resetCounters()
    const second = await readUsageSnapshots("sess_warm", baseDir)
    expect(second).toEqual(first)
    // Warm read is a stat only: not one byte of the transcript is re-read.
    expect(readsFor(path)).toBe(0)
    expect(bytesFor(path)).toBe(0)
  })

  it("reads only the appended tail when a new snapshot lands", async () => {
    const baseDir = tmpDir()
    const path = writeFileFor("sess_tail", baseDir, fillerLines(1200) + snapLine("2026-12-19T01:00:00.000Z", 0.1))
    expect(await readUsageSnapshots("sess_tail", baseDir)).toHaveLength(1)

    const appended =
      JSON.stringify({ seq: 999, ts: "2026-12-19T02:00:00.000Z", kind: "event", output: "y".repeat(120) }) +
      "\n" +
      snapLine("2026-12-19T02:00:01.000Z", 0.25)
    appendFileSync(path, appended, "utf8")

    resetCounters()
    const second = await readUsageSnapshots("sess_tail", baseDir)
    expect(second.map(r => r.costUsd)).toEqual([0.1, 0.25])
    expect(readsFor(path)).toBeGreaterThan(0)
    // Only the appended bytes — never the existing transcript prefix.
    expect(bytesFor(path)).toBeLessThanOrEqual(Buffer.byteLength(appended))
  })

  it("parses an unterminated final line once, then commits it when terminated", async () => {
    const baseDir = tmpDir()
    const first = snapLine("2026-12-19T01:00:00.000Z", 0.1).trimEnd()
    const path = writeFileFor("sess_partial", baseDir, first)
    expect(await readUsageSnapshots("sess_partial", baseDir)).toHaveLength(1)
    // Still unterminated: same result, never double-counted.
    expect(await readUsageSnapshots("sess_partial", baseDir)).toHaveLength(1)

    const second = snapLine("2026-12-19T02:00:00.000Z", 0.2)
    appendFileSync(path, "\n" + second, "utf8")
    const after = await readUsageSnapshots("sess_partial", baseDir)
    expect(after.map(r => r.costUsd)).toEqual([0.1, 0.2])
  })

  it("invalidates on truncation and on a same-size in-place rewrite", async () => {
    const baseDir = tmpDir()
    const path = writeFileFor("sess_rewrite", baseDir, snapLine("2026-12-19T01:00:00.000Z", 0.1))
    expect((await readUsageSnapshots("sess_rewrite", baseDir)).map(r => r.costUsd)).toEqual([0.1])

    // Truncated/shorter file: the cached offset is past EOF.
    const shorter =
      JSON.stringify({ kind: "usage_snapshot", ts: "2026-12-19T03:00:00.000Z", source: "computed", costUsd: 0.3 }) + "\n"
    writeFileSync(path, shorter, "utf8")
    expect((await readUsageSnapshots("sess_rewrite", baseDir)).map(r => r.costUsd)).toEqual([0.3])

    // Same byte length, different value, newer mtime.
    const sameLength = shorter.replace("0.3", "0.4")
    expect(Buffer.byteLength(sameLength)).toBe(Buffer.byteLength(shorter))
    writeFileSync(path, sameLength, "utf8")
    const future = new Date(Date.now() + 10_000)
    utimesSync(path, future, future)
    expect((await readUsageSnapshots("sess_rewrite", baseDir)).map(r => r.costUsd)).toEqual([0.4])
  })

  it("a warm rollup over many sessions reads zero transcript bytes and sees new snapshots", async () => {
    const baseDir = tmpDir()
    const N = 12
    const rows = Array.from({ length: N }, (_, i) => ({ id: `sess_${i}`, kind: "agent-cli" }))
    for (const row of rows) {
      writeFileFor(
        row.id,
        baseDir,
        fillerLines(400) +
          snapLine("2026-12-19T00:30:00.000Z", 0.01) +
          snapLine("2026-12-19T01:00:00.000Z", 0.02),
      )
    }
    const registry = {
      list: () => rows,
      readUsageSnapshots: async (id: string) => readUsageSnapshots(id, baseDir),
      transcriptBaseDir: baseDir,
    } as unknown as SessionsRegistry

    const first = await collectSessionSnapshots(registry)
    expect(first).toHaveLength(N)
    expect(first.every(s => s.snapshots.length === 2)).toBe(true)

    resetCounters()
    const second = await collectSessionSnapshots(registry)
    expect(second).toEqual(first)
    expect([...counters.bytesByPath.values()].reduce((a, b) => a + b, 0)).toBe(0)

    // A snapshot appended to one session is seen by the next rollup, and only
    // that session's tail is read.
    const changed = join(baseDir, "sess_3", "events.jsonl")
    const tail = snapLine("2026-12-19T02:00:00.000Z", 0.03)
    appendFileSync(changed, tail, "utf8")
    resetCounters()
    const third = await collectSessionSnapshots(registry)
    expect(third.find(s => s.sessionId === "sess_3")?.snapshots.map(r => r.costUsd)).toEqual([0.01, 0.02, 0.03])
    expect(third.find(s => s.sessionId === "sess_0")?.snapshots).toHaveLength(2)
    expect(bytesFor(changed)).toBeLessThanOrEqual(Buffer.byteLength(tail))
  })
})
