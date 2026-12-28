/**
 * A kill between the journal append and the transcript line.
 *
 * `recordUsageSnapshot` writes the journal record first, so that window leaves a
 * JOURNAL-AHEAD record: a real spend the transcript never got to hold. On
 * restart the transcript re-derives its next sequence number from the file and
 * reuses the one the orphan took, so both records share an `eventId`.
 *
 * These tests pin the two things that must then be true: the import must not
 * count the reading twice (one `eventId`, nothing appended), and the reader must
 * not let the orphan shadow the later reading — the later one is cumulative and
 * already contains the orphan's spend, so keeping it is what keeps a
 * journal-served total equal to the transcript's instead of below it.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { importUsageJournal } from "../accounts/usage-import.js"
import { appendUsageJournal, resetUsageJournalState, usageJournalDir } from "../accounts/usage-journal.js"
import { readUsageJournalSessions, resetUsageJournalReadCache } from "../accounts/usage-journal-read.js"
import {
  collectSessionSnapshots,
  resetTranscriptSweepCache,
} from "../accounts/usage-rollup-service.js"
import { rollupUsage } from "../accounts/usage-rollup.js"
import type { SessionsRegistry } from "../sessions/types.js"

const SESSION = "sess_crash"
/** First reading, in both files. Baseline of the session. */
const T1 = "2026-07-20T10:00:00.000Z"
/** Journal-ahead reading: appended, then the process died. Never in the transcript. */
const T2 = "2026-07-20T11:00:00.000Z"
/** First reading after the restart: reuses transcript seq 2, cumulative. */
const T3 = "2026-07-20T12:00:00.000Z"
// 11:30 is the window start: T1 (10:00) is then the session's pre-window
// baseline, so the window measures the delta T1 → T3 and nothing else.
const NOW = Date.parse("2026-07-20T12:30:00.000Z")
const WINDOW = "1h"
const SINCE = NOW - 60 * 60 * 1000

let home: string
let transcripts: string
let prevAgentprotoHome: string | undefined

beforeEach(() => {
  prevAgentprotoHome = process.env.AGENTPROTO_HOME
  home = mkdtempSync(join(tmpdir(), "usage-crash-window-"))
  transcripts = join(home, "sessions")
  process.env.AGENTPROTO_HOME = join(home, ".agentproto")
  resetUsageJournalState()
  resetUsageJournalReadCache()
  resetTranscriptSweepCache()
  mkdirSync(join(transcripts, SESSION), { recursive: true })
})

afterEach(() => {
  resetUsageJournalState()
  resetUsageJournalReadCache()
  resetTranscriptSweepCache()
  if (prevAgentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevAgentprotoHome
  rmSync(home, { recursive: true, force: true })
})

function writeTranscript(lines: Array<Record<string, unknown>>): void {
  writeFileSync(
    join(transcripts, SESSION, "events.jsonl"),
    lines.map(l => `${JSON.stringify(l)}\n`).join(""),
    "utf8",
  )
}

function journalRecords(): Array<{ eventId: string; ts: string }> {
  const dir = usageJournalDir()
  return readdirSync(dir)
    .filter(name => name.startsWith("records-"))
    .flatMap(name =>
      readFileSync(join(dir, name), "utf8")
        .split("\n")
        .filter(l => l.trim() !== "")
        .map(l => JSON.parse(l) as { eventId: string; ts: string }),
    )
}

function snapshot(seq: number, ts: string, costUsd: number, tokensIn: number): Record<string, unknown> {
  return { seq, ts, kind: "usage_snapshot", sessionId: SESSION, costUsd, tokensIn, source: "computed" }
}

function registry(): SessionsRegistry {
  return {
    list: () => [{ id: SESSION, kind: "agent-cli" }],
    readUsageSnapshots: async (id: string) => {
      const lines = readFileSync(join(transcripts, id, "events.jsonl"), "utf8")
        .split("\n")
        .filter(l => l.includes("usage_snapshot"))
        .map(l => JSON.parse(l) as { ts: string; costUsd?: number; tokensIn?: number })
      return lines.map(({ ts, costUsd, tokensIn }) => ({
        ts,
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(tokensIn !== undefined ? { tokensIn } : {}),
        source: "computed" as const,
      }))
    },
    transcriptBaseDir: transcripts,
  } as unknown as SessionsRegistry
}

/** The state a kill between the two writes leaves behind. */
function crashBetweenWrites(): void {
  // The transcript got seq 1 only: seq 2's line never landed.
  writeTranscript([snapshot(1, T1, 0.1, 10), { seq: 2, ts: T2, kind: "user-prompt", sessionId: SESSION }])
  // The journal got both writes for seq 2: the one the kill interrupted, then
  // the one the restarted session made with the reused sequence.
  for (const [ts, costUsd, tokensIn] of [
    [T1, 0.1, 10],
    [T2, 0.25, 25],
    [T3, 0.4, 40],
  ] as const) {
    appendUsageJournal({
      sessionId: SESSION,
      transcriptSeq: ts === T1 ? 1 : 2,
      ts,
      usage: { source: "computed", costUsd, tokensIn },
    })
  }
  resetUsageJournalReadCache()
}

describe("a kill between the journal append and the transcript line", () => {
  it("counts the reading once, and lets the later one win over the orphan", async () => {
    crashBetweenWrites()

    // One spend per `eventId` in the journal on disk: three writes, two ids.
    const written = journalRecords()
    expect(written).toHaveLength(3)
    expect(new Set(written.map(r => r.eventId)).size).toBe(2)

    // The reader serves the reading the transcript really holds (T3), not the
    // one the kill left behind (T2). The later reading is cumulative, so it
    // already contains the orphan's spend.
    const read = await readUsageJournalSessions()
    const kept = read.sessions.get(SESSION)!.snapshots
    expect(kept.map(s => s.ts)).toEqual([T1, T3])
    resetUsageJournalReadCache()

    // Neither path counts the reading twice: the journal total and the
    // transcript total are the same number, and it is the real spend.
    const viaCollector = rollupUsage(await collectSessionSnapshots(registry(), { sinceMs: SINCE }), {
      window: WINDOW,
      nowMs: NOW,
    })
    // T1 is the baseline, T3 is the in-window reading: 0.4 - 0.1. Keeping the
    // orphan (T2, 0.25) instead — what the reader used to do — would report
    // 0.15, an under-count of everything the session spent after the kill.
    expect(viaCollector.total.spentUsd).toBeCloseTo(0.3, 12)
    expect(viaCollector.total.tokensIn).toBe(30)

    // And the import does not append a second record for the reading it finds
    // in the transcript: both ids are already journaled.
    const imported = await importUsageJournal({ transcriptBaseDir: transcripts, writtenAt: T3 })
    expect(imported.imported).toBe(0)
    expect(imported.alreadyPresent).toBe(1)
    expect(journalRecords()).toHaveLength(3)
    expect(read.sessions.get(SESSION)!.snapshots).toHaveLength(2)
  })

  it("serves the same total from the journal alone as from the transcript", async () => {
    crashBetweenWrites()
    const { markUsageJournalComplete } = await import("../accounts/usage-journal.js")
    markUsageJournalComplete(T3)
    resetUsageJournalReadCache()
    resetTranscriptSweepCache()

    // Journal-served: the collector takes the session from the journal and does
    // not open its transcript at all.
    const reads: string[] = []
    const serving = {
      ...registry(),
      readUsageSnapshots: async (id: string) => {
        reads.push(id)
        return []
      },
    } as unknown as SessionsRegistry
    const served = rollupUsage(await collectSessionSnapshots(serving, { sinceMs: SINCE }), {
      window: WINDOW,
      nowMs: NOW,
    })
    expect(reads).toEqual([])
    expect(served.total.spentUsd).toBeCloseTo(0.3, 12)
    expect(served.total.tokensIn).toBe(30)
  })
})
