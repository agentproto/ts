/**
 * Background usage-journal backfill: the daemon drains the journal in slices so
 * a windowed `usage_rollup` eventually stops needing transcripts, without
 * paying for the import at boot and without ever claiming completeness it did
 * not prove.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  DEFAULT_BACKFILL_CHUNK_SIZE,
  DEFAULT_BACKFILL_INITIAL_DELAY_MS,
  DEFAULT_BACKFILL_PAUSE_MS,
  startUsageJournalBackfill,
  usageBackfillOptionsFromEnv,
} from "../accounts/usage-backfill.js"
import {
  markUsageJournalComplete,
  resetUsageJournalState,
  usageJournalCompleteThrough,
  usageJournalDir,
} from "../accounts/usage-journal.js"

// Lets one test make a chunk throw. The factory delegates to the real module
// unless flagged, so every other test here exercises production code.
const failer = vi.hoisted(() => ({ failNextChunk: false }))

vi.mock("../accounts/usage-import.js", async importActual => {
  const actual = await importActual<typeof import("../accounts/usage-import.js")>()
  return {
    ...actual,
    importUsageJournalChunk: async (
      opts: Parameters<typeof actual.importUsageJournalChunk>[0],
    ) => {
      if (failer.failNextChunk) {
        failer.failNextChunk = false
        throw new Error("transcript store unreadable")
      }
      return actual.importUsageJournalChunk(opts)
    },
  }
})

const SNAPSHOT_TS = "2026-07-20T10:00:00.000Z"
const LOCK_TS = "2026-07-24T12:00:00.000Z"

let home: string
let transcripts: string
let prevHome: string | undefined
let prevAgentprotoHome: string | undefined

beforeEach(() => {
  prevHome = process.env.HOME
  prevAgentprotoHome = process.env.AGENTPROTO_HOME
  home = mkdtempSync(join(tmpdir(), "usage-backfill-"))
  transcripts = join(home, "sessions")
  process.env.HOME = home
  process.env.AGENTPROTO_HOME = join(home, ".agentproto")
  mkdirSync(transcripts, { recursive: true })
  resetUsageJournalState()
})

afterEach(() => {
  resetUsageJournalState()
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  if (prevAgentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevAgentprotoHome
  rmSync(home, { recursive: true, force: true })
})

/** One session with a single snapshot, appended to the journal when drained. */
function writeSession(sessionId: string): void {
  const dir = join(transcripts, sessionId)
  mkdirSync(dir, { recursive: true })
  const line = JSON.stringify({
    seq: 1,
    ts: SNAPSHOT_TS,
    kind: "usage_snapshot",
    sessionId,
    model: "claude-sonnet-4-5",
    costUsd: 0.5,
    tokensIn: 1_000,
    tokensOut: 400,
    billing: "api-key",
    source: "computed",
  })
  writeFileSync(join(dir, "events.jsonl"), `${line}\n`, "utf8")
}

/** Every record the drain appended, across whatever day files it wrote. */
function journalRecords(): Array<Record<string, unknown>> {
  const dir = usageJournalDir()
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(name => name.startsWith("records-") && name.endsWith(".jsonl"))
    .flatMap(name =>
      readFileSync(join(dir, name), "utf8")
        .split("\n")
        .filter(l => l.trim() !== "")
        .map(l => JSON.parse(l) as Record<string, unknown>),
    )
}

function lockPath(): string {
  return join(usageJournalDir(), ".backfill.lock")
}

function cursorPath(): string {
  return join(usageJournalDir(), ".backfill-cursor")
}

describe("startUsageJournalBackfill", () => {
  it("costs nothing at boot: no disk touch, no drain, before the first tick", () => {
    writeSession("sess_boot")
    const started = performance.now()
    const run = startUsageJournalBackfill({
      initialDelayMs: 60_000,
      chunkSize: 50,
      pauseMs: 1,
      transcriptBaseDir: transcripts,
    })
    const elapsed = performance.now() - started
    try {
      // Only a timer: no journal directory, no lock, no cursor, no record.
      expect(existsSync(usageJournalDir())).toBe(false)
      expect(usageJournalCompleteThrough()).toBeUndefined()
      expect(journalRecords()).toEqual([])
      // The whole hook is one `setTimeout`. Sub-millisecond in practice; the
      // bound is loose so a loaded CI box cannot make this flaky.
      expect(elapsed).toBeLessThan(25)
    } finally {
      run?.stop()
    }
  })

  it("drains in chunks with a pause and stamps complete only at the end", async () => {
    for (const id of ["sess_a", "sess_b", "sess_c", "sess_d", "sess_e"]) writeSession(id)
    const ticks: number[] = []
    let completed = 0
    const drained = startUsageJournalBackfill({
      initialDelayMs: 0,
      chunkSize: 2,
      pauseMs: 1,
      transcriptBaseDir: transcripts,
      onProgress: info => {
        ticks.push(info.sessions)
        expect(info.done).toBe(ticks.length === 3)
        // The marker only appears once the last chunk is in.
        if (!info.done) expect(usageJournalCompleteThrough()).toBeUndefined()
      },
      onComplete: () => {
        completed += 1
      },
    })
    expect(drained).toBeDefined()
    await drained?.done
    expect(ticks).toEqual([2, 2, 1])
    expect(completed).toBe(1)
    expect(usageJournalCompleteThrough()).toBeDefined()
    expect(journalRecords()).toHaveLength(5)
    // A finished pass leaves neither cursor nor lock behind.
    expect(existsSync(cursorPath())).toBe(false)
    expect(existsSync(lockPath())).toBe(false)
  })

  it("resumes an interrupted pass from the cursor instead of starting over", async () => {
    for (const id of ["sess_1", "sess_2", "sess_3", "sess_4"]) writeSession(id)
    const firstChunks: number[] = []
    let first: ReturnType<typeof startUsageJournalBackfill>
    first = startUsageJournalBackfill({
      initialDelayMs: 0,
      chunkSize: 1,
      pauseMs: 1,
      transcriptBaseDir: transcripts,
      onProgress: info => {
        firstChunks.push(info.sessions)
        // Cut the drain after two sessions, as a daemon stop would.
        if (firstChunks.length === 2) first?.stop()
      },
    })
    await first?.done
    expect(firstChunks).toEqual([1, 1])
    expect(usageJournalCompleteThrough()).toBeUndefined()
    expect(existsSync(cursorPath())).toBe(true)
    const cursor = JSON.parse(readFileSync(cursorPath(), "utf8")) as { after?: string }
    expect(cursor.after).toBe("sess_2")
    const stopped = journalRecords()
    expect(stopped).toHaveLength(2)

    // A second run (next boot) picks the pass up where it stopped.
    const rest: Array<string | undefined> = []
    const second = startUsageJournalBackfill({
      initialDelayMs: 0,
      chunkSize: 2,
      pauseMs: 1,
      transcriptBaseDir: transcripts,
      onProgress: info => rest.push(info.after),
    })
    await second?.done
    expect(rest).toEqual(["sess_4"])
    expect(journalRecords()).toHaveLength(4)
    expect(usageJournalCompleteThrough()).toBeDefined()
    expect(existsSync(cursorPath())).toBe(false)
  })

  it("refuses a second instance while one is draining", async () => {
    writeSession("sess_one")
    const run = startUsageJournalBackfill({
      initialDelayMs: 60_000,
      transcriptBaseDir: transcripts,
    })
    try {
      // Same process, so the in-process guard refuses it (the lock covers
      // other processes, tested below).
      expect(startUsageJournalBackfill({ initialDelayMs: 0 })).toBeUndefined()
    } finally {
      run?.stop()
    }
  })

  it("leaves the work alone while another live process holds the lock", async () => {
    writeSession("sess_locked")
    mkdirSync(usageJournalDir(), { recursive: true })
    // pid 1 is alive on every platform, and never us.
    writeFileSync(lockPath(), `${JSON.stringify({ pid: 1, at: LOCK_TS })}\n`, "utf8")
    const run = startUsageJournalBackfill({
      initialDelayMs: 0,
      chunkSize: 5,
      pauseMs: 1,
      transcriptBaseDir: transcripts,
    })
    await run?.done
    expect(usageJournalCompleteThrough()).toBeUndefined()
    expect(journalRecords()).toEqual([])
    // And the other holder's lock is still there, untouched.
    expect(existsSync(lockPath())).toBe(true)
  })

  it("takes over a lock left behind by a dead pid", async () => {
    writeSession("sess_stale")
    mkdirSync(usageJournalDir(), { recursive: true })
    writeFileSync(lockPath(), `${JSON.stringify({ pid: 999_999, at: LOCK_TS })}\n`, "utf8")
    const run = startUsageJournalBackfill({
      initialDelayMs: 0,
      chunkSize: 5,
      pauseMs: 1,
      transcriptBaseDir: transcripts,
    })
    await run?.done
    expect(usageJournalCompleteThrough()).toBeDefined()
    expect(journalRecords()).toHaveLength(1)
    expect(existsSync(lockPath())).toBe(false)
  })

  it("does not stamp a pass that could not read a transcript, and retracts an older claim", async () => {
    writeSession("sess_ok")
    // A directory where the transcript should be: the read fails, so the pass
    // proves nothing about the store and must leave readers on transcripts.
    mkdirSync(join(transcripts, "sess_broken", "events.jsonl"), { recursive: true })
    // A previous pass called the journal complete and was cut short before the
    // ids walked so far (the cursor), so this drain has work to resume — and it
    // cannot stand behind that claim any more once it finds the broken
    // transcript.
    markUsageJournalComplete(LOCK_TS)
    writeFileSync(cursorPath(), `${JSON.stringify({ after: "sess_000", startedAt: LOCK_TS })}\n`, "utf8")
    const run = startUsageJournalBackfill({
      initialDelayMs: 0,
      chunkSize: 5,
      pauseMs: 1,
      transcriptBaseDir: transcripts,
    })
    await run?.done
    expect(usageJournalCompleteThrough()).toBeUndefined()
    // What it could read is imported and kept; only the claim is withheld.
    expect(journalRecords()).toHaveLength(1)
  })

  it("does not stamp a pass whose appends failed", async () => {
    writeSession("sess_append")
    // The day file the drain will append to is a directory: every append
    // fails, so the pass proves nothing and must leave the marker alone.
    mkdirSync(join(usageJournalDir(), `records-${new Date().toISOString().slice(0, 10)}.jsonl`), {
      recursive: true,
    })
    const run = startUsageJournalBackfill({
      initialDelayMs: 0,
      chunkSize: 5,
      pauseMs: 1,
      transcriptBaseDir: transcripts,
    })
    await run?.done
    expect(usageJournalCompleteThrough()).toBeUndefined()
  })

  it("reports a chunk that threw, leaves the cursor, and releases the lock", async () => {
    writeSession("sess_err")
    const errors: unknown[] = []
    failer.failNextChunk = true
    const run = startUsageJournalBackfill({
      initialDelayMs: 0,
      chunkSize: 1,
      pauseMs: 1,
      transcriptBaseDir: transcripts,
      onError: err => errors.push(err),
    })
    await run?.done
    expect(errors).toHaveLength(1)
    expect(String(errors[0])).toContain("transcript store unreadable")
    expect(usageJournalCompleteThrough()).toBeUndefined()
    expect(existsSync(lockPath())).toBe(false)

    // The next start picks the pass up rather than being wedged by the failure.
    const retried = startUsageJournalBackfill({
      initialDelayMs: 0,
      chunkSize: 5,
      pauseMs: 1,
      transcriptBaseDir: transcripts,
    })
    await retried?.done
    expect(usageJournalCompleteThrough()).toBeDefined()
    expect(journalRecords()).toHaveLength(1)
  })
})

describe("usageBackfillOptionsFromEnv", () => {
  it("defaults to on, 200 sessions, 250 ms pause, 10 s delay", () => {
    expect(usageBackfillOptionsFromEnv({})).toEqual({
      enabled: true,
      chunkSize: DEFAULT_BACKFILL_CHUNK_SIZE,
      pauseMs: DEFAULT_BACKFILL_PAUSE_MS,
      initialDelayMs: DEFAULT_BACKFILL_INITIAL_DELAY_MS,
    })
  })

  it("turns off on off/0/false", () => {
    for (const value of ["off", "OFF", "0", "false", " False "]) {
      expect(usageBackfillOptionsFromEnv({ AGENTPROTO_USAGE_BACKFILL: value }).enabled).toBe(false)
    }
    for (const value of ["on", "1", "true", ""]) {
      expect(usageBackfillOptionsFromEnv({ AGENTPROTO_USAGE_BACKFILL: value }).enabled).toBe(true)
    }
  })

  it("reads the chunk, pause and delay, ignoring values it cannot use", () => {
    expect(
      usageBackfillOptionsFromEnv({
        AGENTPROTO_USAGE_BACKFILL_CHUNK: "25",
        AGENTPROTO_USAGE_BACKFILL_PAUSE_MS: "0",
        AGENTPROTO_USAGE_BACKFILL_DELAY_MS: "1500",
      }),
    ).toMatchObject({ chunkSize: 25, pauseMs: 0, initialDelayMs: 1_500 })
    expect(
      usageBackfillOptionsFromEnv({
        AGENTPROTO_USAGE_BACKFILL_CHUNK: "-3",
        AGENTPROTO_USAGE_BACKFILL_PAUSE_MS: "abc",
        AGENTPROTO_USAGE_BACKFILL_DELAY_MS: "1.5",
      }),
    ).toMatchObject({
      chunkSize: DEFAULT_BACKFILL_CHUNK_SIZE,
      pauseMs: DEFAULT_BACKFILL_PAUSE_MS,
      initialDelayMs: DEFAULT_BACKFILL_INITIAL_DELAY_MS,
    })
  })
})
