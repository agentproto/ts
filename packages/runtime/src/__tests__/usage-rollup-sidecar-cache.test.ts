/**
 * Disk-only rows: the sidecar read is pooled and memoised on the sweep.
 *
 * `collectSessionSnapshots` resolves the attribution of every session the
 * registry does not hold from its `index.json` sidecar. Reading those one at a
 * time, blocking, cost a 30-day window ~11 s of the ~52 s it took on a store
 * with 63 000 agent-cli sessions — the sidecars are tiny files, so the cost is
 * latency per file and the fix is a pool, not a faster reader.
 *
 * These tests pin the pool and its freshness budget without a wall clock: the
 * mocked `readFile` counts sidecar reads, so "a second windowed call inside
 * COLD_TTL_MS reads none" and "a fresh sweep re-reads them" are exact
 * assertions rather than timings. The staleness the memo accepts is the one the
 * sweep already accepts for the mtimes it caches for the same window.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const counters = vi.hoisted(() => ({ sidecarReads: [] as string[] }))

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    readFile: (async (path: Parameters<typeof actual.readFile>[0], ...rest: unknown[]) => {
      const key = String(path)
      if (key.endsWith("/index.json")) counters.sidecarReads.push(key)
      return (actual.readFile as (...a: unknown[]) => Promise<unknown>)(path, ...rest)
    }) as typeof actual.readFile,
  }
})

import { collectSessionSnapshots, resetTranscriptSweepCache } from "../accounts/usage-rollup-service.js"
import { resetUsageSnapshotCache } from "../accounts/usage-snapshot-log.js"
import type { UsageSnapshotRecord } from "../accounts/usage-rollup.js"
import type { SessionsRegistry } from "../sessions/types.js"

const NOW = Date.parse("2026-12-22T12:00:00.000Z")
const HOUR = 3_600_000
const dirs: string[] = []

beforeEach(() => {
  counters.sidecarReads.length = 0
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(NOW)
})

afterEach(() => {
  vi.useRealTimers()
  resetUsageSnapshotCache()
  resetTranscriptSweepCache()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function snap(costUsd: number): UsageSnapshotRecord {
  return { ts: "2026-12-22T10:00:00.000Z", costUsd, tokensIn: 10, tokensOut: 5, source: "computed" }
}

/** A store of disk-only sessions: every one has a transcript and a sidecar. */
function store(sessions: Array<{ id: string; kind?: string; harness?: string }>): string {
  const base = mkdtempSync(join(tmpdir(), "usage-sidecar-"))
  dirs.push(base)
  for (const { id, kind, harness } of sessions) {
    const dir = join(base, id)
    mkdirSync(dir, { recursive: true })
    const events = join(dir, "events.jsonl")
    writeFileSync(events, JSON.stringify({ kind: "usage_snapshot", ...snap(1) }) + "\n")
    const when = new Date(NOW - HOUR)
    utimesSync(events, when, when)
    writeFileSync(
      join(dir, "index.json"),
      JSON.stringify({
        id,
        kind: kind ?? "agent-cli",
        status: "exited",
        adapter: "claude-code",
        startedAt: new Date(NOW - HOUR).toISOString(),
        ...(harness !== undefined ? { restart: { harness } } : {}),
      }),
    )
  }
  return base
}

function registryOver(base: string): SessionsRegistry {
  return {
    transcriptBaseDir: base,
    list: () => [],
    readUsageSnapshots: async () => [snap(1)],
  } as unknown as SessionsRegistry
}

describe("disk-only sidecar resolution", () => {
  it("reads every agent-cli sidecar of the window and memoises them on the sweep", async () => {
    const base = store([
      { id: "sess_a" },
      { id: "sess_b" },
      { id: "sess_c" },
      // Not agent-cli: the sidecar is read, the row is dropped.
      { id: "sess_d", kind: "command" },
    ])
    writeFileSync(join(base, "sess_c", ".forgotten"), "")
    const registry = registryOver(base)
    const sinceMs = NOW - 5 * HOUR

    expect((await collectSessionSnapshots(registry, { sinceMs })).map(s => s.sessionId)).toEqual([
      "sess_a",
      "sess_b",
    ])
    // Three sidecars read: a and b (kept), d (dropped as not agent-cli). A
    // forgotten session is `stat`-ed, never opened.
    expect(counters.sidecarReads).toHaveLength(3)
    expect(counters.sidecarReads.some(path => path.includes("sess_c"))).toBe(false)

    // A second windowed call inside the sweep's TTL resolves none of them again.
    counters.sidecarReads.length = 0
    expect((await collectSessionSnapshots(registry, { sinceMs })).map(s => s.sessionId)).toEqual([
      "sess_a",
      "sess_b",
    ])
    expect(counters.sidecarReads).toEqual([])

    // A fresh sweep is what a later TTL window gets, and it re-reads them.
    resetTranscriptSweepCache()
    await collectSessionSnapshots(registry, { sinceMs })
    expect(counters.sidecarReads).toHaveLength(3)
  })

  it("serves the memoised attribution until the sweep expires, then the edited sidecar", async () => {
    const base = store([{ id: "sess_a", harness: "claude-code" }])
    const registry = registryOver(base)
    const sinceMs = NOW - 5 * HOUR

    const first = await collectSessionSnapshots(registry, { sinceMs })
    expect(first[0]?.harness).toBe("claude-code")

    writeFileSync(
      join(base, "sess_a", "index.json"),
      JSON.stringify({
        id: "sess_a",
        kind: "agent-cli",
        status: "exited",
        adapter: "codex",
        startedAt: new Date(NOW - HOUR).toISOString(),
        restart: { harness: "codex" },
      }),
    )
    // Inside the same sweep: the descriptor the sweep already resolved.
    expect((await collectSessionSnapshots(registry, { sinceMs }))[0]?.harness).toBe("claude-code")
    resetTranscriptSweepCache()
    expect((await collectSessionSnapshots(registry, { sinceMs }))[0]?.harness).toBe("codex")
  })

  it("honours a forgotten marker written after the sweep, once the sweep expires", async () => {
    const base = store([{ id: "sess_a" }, { id: "sess_b" }])
    const registry = registryOver(base)
    const sinceMs = NOW - 5 * HOUR

    expect((await collectSessionSnapshots(registry, { sinceMs })).map(s => s.sessionId)).toEqual([
      "sess_a",
      "sess_b",
    ])
    writeFileSync(join(base, "sess_a", ".forgotten"), "")
    // Same staleness budget as the swept mtimes: the verdict is cached with the
    // descriptors the sweep resolved.
    expect((await collectSessionSnapshots(registry, { sinceMs })).map(s => s.sessionId)).toEqual([
      "sess_a",
      "sess_b",
    ])
    resetTranscriptSweepCache()
    expect((await collectSessionSnapshots(registry, { sinceMs })).map(s => s.sessionId)).toEqual(["sess_b"])
  })
})
