/**
 * `usage import`: backfill the local usage journal from existing transcripts.
 * It must mirror the live record shape, write into the import day file while
 * keeping the snapshot timestamp, and be replayable without duplicating one
 * `eventId` or touching the transcript.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { importUsageJournal } from "../accounts/usage-import.js"
import {
  appendUsageJournal,
  markUsageJournalComplete,
  resetUsageJournalState,
  setUsageJournalFsync,
  usageJournalDir,
  usageJournalHealth,
  USAGE_JOURNAL_SCHEMA,
  usageJournalCompleteThrough,
  usageJournalId,
  usageJournalPath,
} from "../accounts/usage-journal.js"

// The import must not infer a successful append from `health.written`: an fsync
// that throws happens AFTER the line reached the file.
const fsFault = vi.hoisted(() => ({ failFsyncOnce: false }))

vi.mock("node:fs", async importActual => {
  const actual = await importActual<typeof import("node:fs")>()
  return {
    ...actual,
    fsyncSync: (...args: Parameters<typeof actual.fsyncSync>) => {
      if (fsFault.failFsyncOnce) {
        fsFault.failFsyncOnce = false
        throw new Error("fsync failed")
      }
      return actual.fsyncSync(...args)
    },
  }
})

const SNAPSHOT_TS_1 = "2026-07-20T10:00:00.000Z"
const SNAPSHOT_TS_2 = "2026-07-22T09:30:00.000Z"
const IMPORT_TS = "2026-07-24T12:00:00.000Z"

let home: string
let transcripts: string
let prevHome: string | undefined
let prevAgentprotoHome: string | undefined

beforeEach(() => {
  prevHome = process.env.HOME
  prevAgentprotoHome = process.env.AGENTPROTO_HOME
  home = mkdtempSync(join(tmpdir(), "usage-import-"))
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

function writeSession(sessionId: string, lines: string[], withIndex: boolean): void {
  const dir = join(transcripts, sessionId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "events.jsonl"), lines.join("\n") + "\n", "utf8")
  if (withIndex) {
    writeFileSync(
      join(dir, "index.json"),
      JSON.stringify({
        id: sessionId,
        kind: "agent-cli",
        status: "killed",
        alive: false,
        startedAt: SNAPSHOT_TS_1,
        workspaceSlug: "default",
        parentSessionId: "sess_parent",
        depth: 1,
        restart: {
          harness: "claude-code",
          accessProfile: {
            profileRef: "team",
            endpoint: "https://api.example.com",
            method: "oauth",
          },
        },
      }),
      "utf8",
    )
  }
}

function journalLines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(l => l.trim() !== "")
    .map(l => JSON.parse(l) as Record<string, unknown>)
}

describe("importUsageJournal", () => {
  it("imports each transcript snapshot once, keeps its ts, and records the import day file", async () => {
    writeSession(
      "sess_import",
      [
        JSON.stringify({ seq: 1, ts: SNAPSHOT_TS_1, kind: "user-prompt", sessionId: "sess_import", text: "hello" }),
        JSON.stringify({
          seq: 2,
          ts: SNAPSHOT_TS_1,
          kind: "usage_snapshot",
          sessionId: "sess_import",
          model: "claude-sonnet-4-5",
          costUsd: 0.5,
          paidCostUsd: 0.25,
          tokensIn: 1_000,
          tokensOut: 400,
          cacheReadTokens: 100,
          reasoningTokens: 50,
          outputIncludesReasoning: true,
          textTokens: 350,
          turns: 2,
          toolCalls: 3,
          durationMs: 12_000,
          contextSize: 200_000,
          contextUsed: 40_000,
          billing: "api-key",
          source: "computed",
        }),
        JSON.stringify({
          seq: 4,
          ts: SNAPSHOT_TS_2,
          kind: "usage_snapshot",
          sessionId: "sess_import",
          model: "claude-sonnet-4-5",
          costUsd: 1.25,
          tokensIn: 2_500,
          tokensOut: 900,
          billing: "api-key",
          source: "computed",
        }),
        JSON.stringify({ seq: 5, ts: SNAPSHOT_TS_2, kind: "usage_snapshot", sessionId: "sess_import" }),
      ],
      true,
    )
    const transcriptPath = join(transcripts, "sess_import", "events.jsonl")
    const transcriptBefore = readFileSync(transcriptPath, "utf8")

    const first = await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })
    expect(first).toEqual({
      sessionsScanned: 1,
      snapshotsFound: 2,
      imported: 2,
      alreadyPresent: 0,
      invalid: 1,
      failed: 0,
      unreadable: 0,
      diverged: 0,
    })

    const dayFile = usageJournalPath(IMPORT_TS)
    expect(existsSync(dayFile)).toBe(true)
    const records = journalLines(dayFile)
    expect(records).toHaveLength(2)
    expect(records.map(r => [r.seq, r.transcriptSeq, r.ts, r.sessionId])).toEqual([
      [1, 2, SNAPSHOT_TS_1, "sess_import"],
      [2, 4, SNAPSHOT_TS_2, "sess_import"],
    ])
    expect(records[0]).toMatchObject({
      schema: USAGE_JOURNAL_SCHEMA,
      eventId: `${usageJournalId()}:sess_import:2`,
      account: "team",
      harness: "claude-code",
      workspace: "default",
      parentSessionId: "sess_parent",
      depth: 1,
      model: "claude-sonnet-4-5",
      billing: "api-key",
      source: "computed",
      usage: {
        costUsd: "0.5",
        paidCostUsd: "0.25",
        tokensIn: 1_000,
        tokensOut: 400,
        cacheReadTokens: 100,
        reasoningTokens: 50,
        outputIncludesReasoning: true,
        textTokens: 350,
      },
    })

    // Replay: nothing is appended, nothing duplicates, the transcript is untouched.
    const second = await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })
    expect(second).toEqual({ ...first, imported: 0, alreadyPresent: 2 })
    expect(journalLines(dayFile)).toHaveLength(2)
    expect(readFileSync(transcriptPath, "utf8")).toBe(transcriptBefore)
  })

  it("marks the journal complete only after a clean pass", async () => {
    writeSession(
      "sess_complete",
      [
        JSON.stringify({
          seq: 1,
          ts: SNAPSHOT_TS_1,
          kind: "usage_snapshot",
          sessionId: "sess_complete",
          costUsd: 0.5,
          source: "computed",
        }),
      ],
      false,
    )
    expect(usageJournalCompleteThrough()).toBeUndefined()
    await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })
    expect(usageJournalCompleteThrough()).toBe(Date.parse(IMPORT_TS))
  })

  it("does not re-stamp the marker after a post-write append failure", async () => {
    // The scenario that used to slip through: the line is in the file when the
    // fsync throws, so `health.written` grew, the import recorded `imported`,
    // and the final predicate re-stamped the marker the failure had retracted.
    writeSession(
      "sess_fsync",
      [JSON.stringify({ seq: 1, ts: SNAPSHOT_TS_1, kind: "usage_snapshot", sessionId: "sess_fsync", costUsd: 0.5, source: "computed" })],
      false,
    )
    markUsageJournalComplete(IMPORT_TS)
    setUsageJournalFsync(true)
    try {
      fsFault.failFsyncOnce = true
      const result = await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })
      expect(result.failed).toBe(1)
      expect(result.imported).toBe(0)
      expect(usageJournalCompleteThrough()).toBeUndefined()
    } finally {
      setUsageJournalFsync(false)
    }
  })

  it("returns zero counts for a missing transcript root and skips directories without events.jsonl", async () => {
    expect(await importUsageJournal({ transcriptBaseDir: join(home, "missing") })).toMatchObject({
      sessionsScanned: 0,
      imported: 0,
    })
    mkdirSync(join(transcripts, "sess_empty"), { recursive: true })
    writeSession(
      "sess_plain",
      [JSON.stringify({ seq: 1, ts: SNAPSHOT_TS_1, kind: "usage_snapshot", sessionId: "sess_plain", costUsd: 0.1, source: "computed" })],
      false,
    )
    expect(await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })).toMatchObject({
      sessionsScanned: 1,
      snapshotsFound: 1,
      imported: 1,
      alreadyPresent: 0,
    })
  })

  it("skips forgotten sessions like the rollup does", async () => {
    writeSession(
      "sess_forgotten",
      [JSON.stringify({ seq: 1, ts: SNAPSHOT_TS_1, kind: "usage_snapshot", sessionId: "sess_forgotten", costUsd: 1, source: "computed" })],
      false,
    )
    writeFileSync(join(transcripts, "sess_forgotten", ".forgotten"), "", "utf8")
    const result = await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })
    expect(result).toMatchObject({ sessionsScanned: 0, snapshotsFound: 0, imported: 0 })
    expect(existsSync(usageJournalPath(IMPORT_TS))).toBe(false)
  })

  it("does not stamp the marker when a transcript cannot be read", async () => {
    // A directory where the transcript should be: `access` succeeds, the read
    // fails, so the pass proves nothing about the store.
    mkdirSync(join(transcripts, "sess_broken", "events.jsonl"), { recursive: true })
    const result = await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })
    expect(result.failed).toBe(0)
    expect(usageJournalCompleteThrough()).toBeUndefined()
  })

  it("does not stamp the marker for a snapshot the journal cannot represent", async () => {
    // The transcript reader keeps a snapshot without an integer `seq`; the
    // importer cannot mint an `eventId` for it, so the journal would be missing
    // a record the rollup counts.
    writeSession(
      "sess_no_seq",
      [
        JSON.stringify({ ts: SNAPSHOT_TS_1, kind: "usage_snapshot", sessionId: "sess_no_seq", costUsd: 0.5, source: "computed" }),
      ],
      false,
    )
    const result = await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })
    expect(result.invalid).toBe(1)
    expect(usageJournalCompleteThrough()).toBeUndefined()
  })

  it("does not stamp the marker when an append fails", async () => {
    writeSession(
      "sess_append_fail",
      [JSON.stringify({ seq: 1, ts: SNAPSHOT_TS_1, kind: "usage_snapshot", sessionId: "sess_append_fail", costUsd: 0.5, source: "computed" })],
      false,
    )
    // The day file the pass appends to is a directory: every append fails.
    mkdirSync(usageJournalPath(IMPORT_TS), { recursive: true })
    const result = await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })
    expect(result.failed).toBe(1)
    expect(usageJournalCompleteThrough()).toBeUndefined()
  })

  it("retracts a previous marker when a later pass cannot journal everything", async () => {
    writeSession(
      "sess_retract",
      [JSON.stringify({ seq: 1, ts: SNAPSHOT_TS_1, kind: "usage_snapshot", sessionId: "sess_retract", costUsd: 0.5, source: "computed" })],
      false,
    )
    await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })
    expect(usageJournalCompleteThrough()).toBe(Date.parse(IMPORT_TS))

    // A later pass over a store it cannot finish must not leave the old claim
    // standing: readers would serve a journal that is now incomplete.
    mkdirSync(join(transcripts, "sess_later", "events.jsonl"), { recursive: true })
    await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })
    expect(usageJournalCompleteThrough()).toBeUndefined()

    // And a clean pass puts it back.
    rmSync(join(transcripts, "sess_later"), { recursive: true, force: true })
    await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })
    expect(usageJournalCompleteThrough()).toBe(Date.parse(IMPORT_TS))
  })

  it("does not stamp the marker when the transcript root cannot be listed", async () => {
    // A FILE where the sessions directory should be: `readdir` fails with
    // ENOTDIR, which is not an empty store — this pass saw none of it.
    const notADir = join(home, "not-a-dir")
    writeFileSync(notADir, "", "utf8")
    const result = await importUsageJournal({ transcriptBaseDir: notADir, writtenAt: IMPORT_TS })
    expect(result.unreadable).toBe(1)
    expect(usageJournalCompleteThrough()).toBeUndefined()
  })

  it("treats a store that vanishes between passes as nothing to prove", async () => {
    // ENOENT is an empty store, not a failure: a fresh install stamps nothing
    // and breaks nothing, and an existing marker is left alone.
    await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })
    const marker = usageJournalCompleteThrough()
    const result = await importUsageJournal({
      transcriptBaseDir: join(home, "gone"),
      writtenAt: IMPORT_TS,
    })
    expect(result.unreadable).toBe(0)
    expect(usageJournalCompleteThrough()).toBe(marker)
  })

  it("counts an unreadable transcript instead of reporting a clean pass", async () => {
    mkdirSync(join(transcripts, "sess_unreadable", "events.jsonl"), { recursive: true })
    const result = await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })
    expect(result.unreadable).toBe(1)
    expect(usageJournalCompleteThrough()).toBeUndefined()
  })

  it("refuses a marker it could not have retracted on a read-only journal", async () => {
    // A read-only store is exactly what makes appends fail, and it is readable
    // but not unlinkable: the claim cannot be retracted there, so it cannot be
    // trusted either.
    if (typeof process.getuid === "function" && process.getuid() === 0) return
    mkdirSync(usageJournalDir(), { recursive: true })
    markUsageJournalComplete(IMPORT_TS)
    expect(usageJournalCompleteThrough()).toBe(Date.parse(IMPORT_TS))
    chmodSync(usageJournalDir(), 0o500)
    try {
      expect(usageJournalCompleteThrough()).toBeUndefined()
    } finally {
      chmodSync(usageJournalDir(), 0o700)
    }
    expect(usageJournalCompleteThrough()).toBe(Date.parse(IMPORT_TS))
  })

  it("retracts the marker when a live append fails", async () => {
    // A daemon that cannot write a line can no longer claim its journal holds
    // everything — and the claim must not survive the restart that follows,
    // because `usageJournalHealth` (the in-process guard) resets to zero.
    writeSession(
      "sess_live_fail",
      [JSON.stringify({ seq: 1, ts: SNAPSHOT_TS_1, kind: "usage_snapshot", sessionId: "sess_live_fail", costUsd: 0.5, source: "computed" })],
      false,
    )
    await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: IMPORT_TS })
    expect(usageJournalCompleteThrough()).toBe(Date.parse(IMPORT_TS))

    // Make the next append fail, then pretend the daemon restarted.
    const dayFile = usageJournalPath(IMPORT_TS)
    rmSync(dayFile, { force: true })
    mkdirSync(dayFile, { recursive: true })
    appendUsageJournal({
      sessionId: "sess_live_fail",
      transcriptSeq: 2,
      ts: SNAPSHOT_TS_2,
      writtenAt: IMPORT_TS,
      usage: { source: "computed", costUsd: 0.1 },
    })
    resetUsageJournalState()
    expect(usageJournalHealth().failed).toBe(0)
    expect(usageJournalCompleteThrough()).toBeUndefined()
  })

  it("falls back to the event ts when writtenAt is not an ISO date", () => {
    appendUsageJournal({
      sessionId: "sess_bad_day",
      transcriptSeq: 1,
      ts: SNAPSHOT_TS_1,
      writtenAt: "not-a-date",
      usage: { source: "none" },
    })
    const dayFile = usageJournalPath(SNAPSHOT_TS_1)
    expect(existsSync(dayFile)).toBe(true)
    expect(journalLines(dayFile)).toHaveLength(1)
  })
})
