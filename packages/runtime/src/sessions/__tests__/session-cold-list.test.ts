/**
 * The cold-history fallback (`session-cold-list.ts`): the on-disk sidecar
 * mapped back into a descriptor, so the listers can serve sessions the
 * registry dropped at boot (`HISTORY_CAP`). Hermetic — every read is
 * pointed at a temp dir, never the real `~/.agentproto`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  COLD_TTL_MS,
  coldSessionDescriptor,
  coldSessionRows,
  coldSessionRowsSince,
  isForgottenSession,
  listSessionHistory,
  mayHoldRecordsSince,
  resetColdSessionCache,
  sessionDescriptorFromIndexEntry,
} from "../cold-list.js"
import { readAllSessionIndexes, type SessionIndexEntry } from "../index-store.js"
import type { SessionDescriptor } from "../types.js"

vi.mock("node:fs/promises", { spy: true })

let baseDir: string

const writeSidecar = (id: string, entry: Partial<SessionIndexEntry>): void => {
  const dir = join(baseDir, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "index.json"), JSON.stringify({ id, ...entry }))
}

const writeEvents = (id: string, lines: object[]): void => {
  const dir = join(baseDir, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "events.jsonl"), lines.map(l => JSON.stringify(l)).join("\n") + "\n")
}

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), "session-cold-"))
  resetColdSessionCache()
})

afterEach(() => {
  resetColdSessionCache()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.mocked(readdir).mockClear()
  vi.mocked(readFile).mockClear()
  rmSync(baseDir, { recursive: true, force: true })
})

const entry = (overrides: Partial<SessionIndexEntry> = {}): SessionIndexEntry => ({
  id: "sess_cold1",
  kind: "agent-cli",
  status: "exited",
  alive: false,
  startedAt: "2026-05-01T10:00:00.000Z",
  ...overrides,
})

describe("sessionDescriptorFromIndexEntry", () => {
  it("carries the sidecar's identity and flags a cold, terminal row", () => {
    const desc = sessionDescriptorFromIndexEntry(
      entry({
        label: "review: pr-42",
        title: "Review PR 42",
        cwd: "/repo/agentproto",
        workspaceSlug: "agentproto",
        adapter: "claude-code",
        origin: "review",
        depth: 2,
        parentSessionId: "sess_parent",
        lastActivityAt: "2026-05-01T11:00:00.000Z",
      }),
    )
    expect(desc).toMatchObject({
      id: "sess_cold1",
      kind: "agent-cli",
      status: "exited",
      alive: false,
      cold: true,
      pid: null,
      label: "review: pr-42",
      title: "Review PR 42",
      cwd: "/repo/agentproto",
      workspaceSlug: "agentproto",
      adapterSlug: "claude-code",
      origin: "review",
      depth: 2,
      parentSessionId: "sess_parent",
      lastActivityAt: "2026-05-01T11:00:00.000Z",
    })
  })

  it("reclassifies a stale live status to killed — the registry holds no process", () => {
    for (const stale of ["running", "starting"] as const) {
      const desc = sessionDescriptorFromIndexEntry(entry({ status: stale, alive: true }))
      expect(desc.status).toBe("killed")
      expect(desc.alive).toBe(false)
    }
  })

  it("keeps every genuinely terminal status", () => {
    for (const status of ["exited", "killed", "error"] as const) {
      expect(sessionDescriptorFromIndexEntry(entry({ status })).status).toBe(status)
    }
  })

  it("falls back to safe defaults for an unknown kind and a missing slug", () => {
    const desc = sessionDescriptorFromIndexEntry(entry({ kind: "wat" }))
    expect(desc.kind).toBe("agent-cli")
    expect(desc.workspaceSlug).toBe("default")
  })

  it("preserves `archived` so the listers can still hide archived history", () => {
    expect(sessionDescriptorFromIndexEntry(entry({ archived: true })).archived).toBe(true)
    expect(sessionDescriptorFromIndexEntry(entry()).archived).toBeUndefined()
  })
})

describe("coldSessionRows — the TTL-cached scan", () => {
  it("reads every sidecar under the base dir, newest activity first", async () => {
    writeSidecar("sess_old", entry({ id: "sess_old", lastActivityAt: "2026-05-01T09:00:00.000Z" }))
    writeSidecar("sess_new", entry({ id: "sess_new", lastActivityAt: "2026-05-02T09:00:00.000Z" }))
    expect((await coldSessionRows(baseDir)).map(s => s.id)).toEqual(["sess_new", "sess_old"])
  })

  it("recovers a session with no sidecar from its transcript tail", async () => {
    writeEvents("sess_derived", [
      { seq: 1, ts: "2026-05-03T10:00:00.000Z", kind: "user-prompt", text: "hello" },
    ])
    const rows = await coldSessionRows(baseDir)
    expect(rows.map(s => s.id)).toEqual(["sess_derived"])
    expect(rows[0]!.cold).toBe(true)
  })

  it("returns [] for a base dir that does not exist", async () => {
    expect(await coldSessionRows(join(baseDir, "nope"))).toEqual([])
  })

  it("serves the cached scan inside the TTL window and re-reads at expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    writeSidecar("sess_a", entry({ id: "sess_a", lastActivityAt: "2026-05-01T09:00:00.000Z" }))
    expect((await coldSessionRows(baseDir, 1_000)).map(s => s.id)).toEqual(["sess_a"])

    // Inside the window: the new sidecar is invisible (still cached) …
    writeSidecar("sess_b", entry({ id: "sess_b", lastActivityAt: "2026-05-02T09:00:00.000Z" }))
    expect((await coldSessionRows(baseDir, 1_000 + COLD_TTL_MS - 1)).map(s => s.id)).toEqual(["sess_a"])

    // … and a fresh scan picks it up.
    expect((await coldSessionRows(baseDir, 1_000 + COLD_TTL_MS)).map(s => s.id)).toEqual(["sess_b", "sess_a"])

    // A different base dir never reuses another dir's cache.
    const other = mkdtempSync(join(tmpdir(), "session-cold-other-"))
    try {
      mkdirSync(join(other, "sess_c"), { recursive: true })
      writeFileSync(
        join(other, "sess_c", "index.json"),
        JSON.stringify({ ...entry(), id: "sess_c" }),
      )
      expect((await coldSessionRows(baseDir, 1_000 + COLD_TTL_MS)).map(s => s.id)).toEqual(["sess_b", "sess_a"])
      expect((await coldSessionRows(other, 1_000 + COLD_TTL_MS)).map(s => s.id)).toEqual(["sess_c"])
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  it("matches the synchronous scan for ties, legacy transcripts, and forgotten rows", async () => {
    for (const id of ["sess_z", "sess_a", "sess_forgotten"]) {
      writeSidecar(id, entry({ id, archived: id === "sess_z" }))
    }
    writeFileSync(join(baseDir, "sess_forgotten", ".forgotten"), "")
    writeEvents("sess_legacy", [{ kind: "user-prompt", text: "legacy" }])
    writeEvents("sess_corrupt", [{ kind: "user-prompt", text: "recover" }])
    writeFileSync(join(baseDir, "sess_corrupt", "index.json"), "{")
    mkdirSync(join(baseDir, "sess_empty"))
    writeFileSync(join(baseDir, "unrelated.txt"), "")

    const expected = readAllSessionIndexes(baseDir)
      .filter(row => !isForgottenSession(row.id, baseDir))
      .map(sessionDescriptorFromIndexEntry)
    expect(await coldSessionRows(baseDir)).toEqual(expected)
  })

  it("shares one scan between concurrent callers", async () => {
    writeSidecar("sess_a", entry({ id: "sess_a" }))
    const [first, second] = await Promise.all([coldSessionRows(baseDir), coldSessionRows(baseDir)])
    expect(readdir).toHaveBeenCalledTimes(1)
    expect(first).toHaveLength(1)
    expect(second).toBe(first)
  })

  it("does not cache a scan invalidated while it was in flight", async () => {
    writeSidecar("sess_a", entry({ id: "sess_a" }))
    const pending = coldSessionRows(baseDir)
    resetColdSessionCache()
    await pending

    writeSidecar("sess_b", entry({ id: "sess_b" }))
    expect(await coldSessionRows(baseDir)).toHaveLength(2)
    expect(readdir).toHaveBeenCalledTimes(2)
  })

  it("releases the cached rows at the TTL without a later lookup", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    const now = Date.now()
    writeSidecar("sess_a", entry({ id: "sess_a" }))
    const first = await coldSessionRows(baseDir, now)
    writeSidecar("sess_b", entry({ id: "sess_b" }))

    vi.advanceTimersByTime(COLD_TTL_MS - 1)
    expect(await coldSessionRows(baseDir, now)).toBe(first)
    vi.advanceTimersByTime(1)
    // Keep the lookup clock fixed so only the expiry timer can evict the rows.
    expect((await coldSessionRows(baseDir, now)).map(row => row.id)).toContain("sess_b")
  })

  it("counts the TTL from the end of the scan, so a slow scan still serves the next call", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    writeSidecar("sess_a", entry({ id: "sess_a" }))
    const real = vi.mocked(readFile).getMockImplementation() ?? (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).readFile
    vi.mocked(readFile).mockImplementationOnce((async (...args: Parameters<typeof readFile>) => {
      vi.advanceTimersByTime(COLD_TTL_MS + 10_000)
      return await real(...args)
    }) as typeof readFile)

    const first = await coldSessionRows(baseDir)
    vi.advanceTimersByTime(COLD_TTL_MS - 1)
    expect(await coldSessionRows(baseDir)).toBe(first)
    expect(readdir).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(await coldSessionRows(baseDir)).not.toBe(first)
  })

  it("yields between batches while scanning 20,000 directories", async () => {
    for (let i = 0; i < 20_000; i++) {
      const id = `sess_${i}`
      writeSidecar(id, entry({ id }))
    }
    const immediate = vi.spyOn(globalThis, "setImmediate")
    const period = 50
    let expected = performance.now() + period
    let maxDelay = 0
    let finishTick: (() => void) | undefined
    const timer = setInterval(() => {
      const now = performance.now()
      maxDelay = Math.max(maxDelay, now - expected)
      expected = now + period
      finishTick?.()
    }, period)
    try {
      const rows = await coldSessionRows(baseDir)
      const yields = immediate.mock.calls.length
      await new Promise<void>(resolve => { finishTick = resolve })
      if (process.env.MEASURE_COLD_SCAN === "1") {
        console.info(`Maximum 50 ms timer delay: ${maxDelay.toFixed(1)} ms`)
      }
      expect(rows).toHaveLength(20_000)
      // Check the batch boundaries, since wall-clock timing depends on CI load.
      expect(yields).toBeGreaterThanOrEqual(Math.ceil(20_000 / 64) - 1)
    } finally {
      clearInterval(timer)
    }
  }, 60_000)
})

describe("coldSessionRowsSince: only what may hold records since then", () => {
  const HOUR = 3_600_000

  it("keeps a session whose file carries an old modification time (copied or restored)", async () => {
    writeSidecar("sess_restored", entry({ id: "sess_restored", label: "L" }))
    writeEvents("sess_restored", [{ seq: 1, kind: "user-prompt", text: "x", ts: new Date().toISOString() }])
    const old = new Date("2020-01-01T00:00:00Z")
    utimesSync(join(baseDir, "sess_restored", "events.jsonl"), old, old)
    utimesSync(join(baseDir, "sess_restored", "index.json"), old, old)

    const rows = await coldSessionRowsSince(Date.now() - HOUR, baseDir)
    expect(rows).toEqual(await coldSessionRows(baseDir))
    expect(rows.map(s => [s.id, s.label])).toEqual([["sess_restored", "L"]])
  })

  it("leaves out an untouched session without reading its sidecar", async () => {
    writeSidecar("sess_a", entry({ id: "sess_a" }))
    writeEvents("sess_a", [{ seq: 1, kind: "user-prompt", text: "x" }])
    expect(await coldSessionRowsSince(Date.now() + HOUR, baseDir)).toEqual([])
    expect(readFile).not.toHaveBeenCalled()
  })

  it("recovers a session with no sidecar and leaves out a forgotten one", async () => {
    writeEvents("sess_bare", [{ seq: 1, ts: "2026-05-01T10:00:00.000Z", kind: "user-prompt", text: "x" }])
    writeSidecar("sess_gone", entry({ id: "sess_gone" }))
    writeEvents("sess_gone", [{ seq: 1, kind: "user-prompt", text: "x" }])
    writeFileSync(join(baseDir, "sess_gone", ".forgotten"), "")
    expect((await coldSessionRowsSince(Date.now() - HOUR, baseDir)).map(s => s.id)).toEqual(["sess_bare"])
  })

  it("reuses one scan for the pages of a sliding window, and scans again for an earlier start", async () => {
    writeSidecar("sess_a", entry({ id: "sess_a" }))
    writeEvents("sess_a", [{ seq: 1, kind: "user-prompt", text: "x" }])
    const since = Date.now() - HOUR
    const first = await coldSessionRowsSince(since, baseDir)
    expect(await coldSessionRowsSince(since + 5_000, baseDir)).toBe(first)
    expect(readdir).toHaveBeenCalledTimes(1)
    await coldSessionRowsSince(since - HOUR, baseDir)
    expect(readdir).toHaveBeenCalledTimes(2)
  })

  it("takes the later of the modification and change times", () => {
    expect(mayHoldRecordsSince({ mtimeMs: 0, ctimeMs: 100_000 }, 100_000)).toBe(true)
    expect(mayHoldRecordsSince({ mtimeMs: 100_000, ctimeMs: 0 }, 100_000)).toBe(true)
    expect(mayHoldRecordsSince({ mtimeMs: 50_000, ctimeMs: 50_000 }, 100_000)).toBe(false)
  })
})

describe("coldSessionDescriptor — the single-id rescue", () => {
  it("reads one sidecar by id", () => {
    writeSidecar("sess_one", entry({ id: "sess_one", label: "the one" }))
    expect(coldSessionDescriptor("sess_one", baseDir)?.label).toBe("the one")
  })

  it("derives from the transcript when the sidecar is missing", () => {
    writeEvents("sess_tail", [
      { seq: 1, ts: "2026-05-03T10:00:00.000Z", kind: "user-prompt", text: "prompt" },
      { seq: 2, ts: "2026-05-03T10:00:01.000Z", kind: "text-delta", text: "reply" },
    ])
    const desc = coldSessionDescriptor("sess_tail", baseDir)
    expect(desc?.id).toBe("sess_tail")
    expect(desc?.kind).toBe("agent-cli")
    expect(desc?.cold).toBe(true)
  })

  it("returns undefined for an id nothing on disk knows", () => {
    expect(coldSessionDescriptor("sess_ghost", baseDir)).toBeUndefined()
  })

  it("rejects path-like ids before they reach the filesystem", () => {
    // A caller-supplied id becomes half of `join(baseDir, id, …)`; a
    // traversal must not read an index.json outside the store.
    for (const evil of ["../outside", "a/b", "..", ".", "a\\b", "", "a".repeat(201)]) {
      expect(coldSessionDescriptor(evil, baseDir)).toBeUndefined()
    }
  })
})

describe("listSessionHistory with ids", () => {
  const registry = (held: SessionDescriptor[] = []) => ({
    transcriptBaseDir: baseDir,
    list: () => held,
    get: () => undefined,
    hasSessionForHistory: async () => true,
  })

  it("reads only the named sessions, never the store", async () => {
    for (let i = 0; i < 50; i++) writeSidecar(`sess_other${i}`, entry())
    writeSidecar("sess_cold1", entry({ label: "wanted" }))
    writeEvents("sess_bare", [{ t: "2026-05-01T10:00:00.000Z", kind: "text-delta", text: "hi" }])

    const rows = await listSessionHistory(registry(), ["sess_cold1", "sess_bare", "sess_absent", "../sess_other1"])

    expect(rows.map(r => r.id)).toEqual(["sess_cold1", "sess_bare"])
    expect(rows[0]).toMatchObject({ label: "wanted", cold: true, alive: false })
    expect(readdir).not.toHaveBeenCalled()
    expect(readFile).toHaveBeenCalledTimes(3)
  })

  it("keeps the registry's own row and reads nothing for it", async () => {
    const live = { ...sessionDescriptorFromIndexEntry(entry()), label: "from the registry" }
    writeSidecar("sess_cold1", entry({ label: "from disk" }))
    const rows = await listSessionHistory(registry([live]), ["sess_cold1"])
    expect(rows).toEqual([live])
    expect(readFile).not.toHaveBeenCalled()
  })

  it("leaves out forgotten sessions and those the registry can no longer open", async () => {
    writeSidecar("sess_cold1", entry())
    writeFileSync(join(baseDir, "sess_cold1", ".forgotten"), "")
    writeSidecar("sess_closed", entry({ id: "sess_closed" }))
    const reg = { ...registry(), hasSessionForHistory: async (id: string) => id !== "sess_closed" }
    expect(await listSessionHistory(reg, ["sess_cold1", "sess_closed"])).toEqual([])
  })
})

describe("listSessionHistory with a predicate", () => {
  it("checks only the rows it accepts, not every session of the store", async () => {
    for (let i = 0; i < 50; i++) writeSidecar(`sess_other${i}`, entry({ id: `sess_other${i}` }))
    writeSidecar("sess_cold1", entry({ label: "wanted" }))
    const checked: string[] = []
    const reg = {
      transcriptBaseDir: baseDir,
      list: () => [],
      get: () => undefined,
      hasSessionForHistory: async (id: string) => {
        checked.push(id)
        return true
      },
    }
    const rows = await listSessionHistory(reg, undefined, row => row.label === "wanted")
    expect(rows.map(r => r.id)).toEqual(["sess_cold1"])
    expect(checked).toEqual(["sess_cold1"])
  })

  it.each([undefined, ["sess_cold1"]])(
    "leaves out a stale sidecar that matches when the registry's own row does not (ids: %s)",
    async ids => {
      writeSidecar("sess_cold1", entry({ label: "wanted" }))
      const held = { ...sessionDescriptorFromIndexEntry(entry()), label: "renamed since" }
      const reg = {
        transcriptBaseDir: baseDir,
        list: () => [held],
        get: () => held,
        hasSessionForHistory: async () => true,
      }
      expect(await listSessionHistory(reg, ids, row => row.label === "wanted")).toEqual([])
      expect(await listSessionHistory(reg, ids, row => row.label === "renamed since")).toEqual([held])
    },
  )
})
