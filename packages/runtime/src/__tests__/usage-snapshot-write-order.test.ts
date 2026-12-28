/**
 * The journal record and the transcript line for one `usage_snapshot` cannot be
 * written atomically. The ORDER is what makes the pair safe: the journal goes
 * first, so a kill between the two leaves a record the rollup counts (a real
 * spend) instead of a transcript snapshot the journal — and therefore a
 * journal-served window — would silently drop.
 *
 * The journal module is wrapped here (pass-through) only to observe what the
 * transcript file held at the instant of the append.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const seen = vi.hoisted(() => ({ transcriptAtAppend: [] as string[], eventsPath: "" }))

vi.mock("../accounts/usage-journal.js", async importActual => {
  const actual = await importActual<typeof import("../accounts/usage-journal.js")>()
  return {
    ...actual,
    appendUsageJournal: (input: Parameters<typeof actual.appendUsageJournal>[0]) => {
      // Whatever the transcript holds right now, before the append happens.
      try {
        seen.transcriptAtAppend.push(readFileSync(seen.eventsPath, "utf8"))
      } catch {
        seen.transcriptAtAppend.push("")
      }
      return actual.appendUsageJournal(input)
    },
  }
})

const { createTranscriptWriter } = await import("../transcripts/transcript-writer.js")
const { resetUsageJournalState } = await import("../accounts/usage-journal.js")

let home: string
let transcripts: string
let prevHome: string | undefined
let prevAgentprotoHome: string | undefined

beforeEach(() => {
  prevHome = process.env.HOME
  prevAgentprotoHome = process.env.AGENTPROTO_HOME
  home = mkdtempSync(join(tmpdir(), "usage-write-order-"))
  transcripts = join(home, "sessions")
  process.env.HOME = home
  process.env.AGENTPROTO_HOME = join(home, ".agentproto")
  seen.transcriptAtAppend.length = 0
  // The journal id is cached per process: a new home needs a new directory.
  resetUsageJournalState()
  seen.eventsPath = join(transcripts, "sess_order", "events.jsonl")
})

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  if (prevAgentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevAgentprotoHome
  rmSync(home, { recursive: true, force: true })
})

/** Every journal record written, whatever day file the write landed in: the
 *  writer picks it from the `ts` it stamps, so a second clock read here could
 *  disagree across midnight. */
function journalRecords(): Array<{ transcriptSeq: number; ts: string }> {
  const dir = join(home, ".agentproto", "usage")
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(name => name.startsWith("records-") && name.endsWith(".jsonl"))
    .flatMap(name =>
      readFileSync(join(dir, name), "utf8")
        .split("\n")
        .filter(l => l.trim() !== "")
        .map(l => JSON.parse(l) as { transcriptSeq: number; ts: string }),
    )
}

describe("usage_snapshot write order", () => {
  it("writes the journal record before the transcript line, with the same seq and ts", async () => {
    const writer = createTranscriptWriter({ baseDir: transcripts })
    writer.recordUsageSnapshot("sess_order", { source: "computed", costUsd: 0.5, tokensIn: 10 })
    expect(seen.transcriptAtAppend).toHaveLength(1)
    // The transcript had no snapshot line yet when the journal was appended.
    expect(seen.transcriptAtAppend[0]).not.toContain("usage_snapshot")

    await writer.drain?.("sess_order")
    const line = readFileSync(seen.eventsPath, "utf8")
      .split("\n")
      .filter(l => l.includes("usage_snapshot"))
      .map(l => JSON.parse(l) as { seq: number; ts: string })
    expect(line).toHaveLength(1)
    const journal = journalRecords()
    expect(journal).toHaveLength(1)
    // Same pair, so the mirror really is a mirror and not a second measurement.
    expect(journal[0]!.transcriptSeq).toBe(line[0]!.seq)
    expect(journal[0]!.ts).toBe(line[0]!.ts)
    await writer.close?.("sess_order")
    expect(existsSync(seen.eventsPath)).toBe(true)
  })

  it("keeps the sequence dense and shared by both files across writes", async () => {
    const writer = createTranscriptWriter({ baseDir: transcripts })
    writer.recordUsageSnapshot("sess_order", { source: "computed", costUsd: 0.1 })
    writer.recordUsageSnapshot("sess_order", { source: "computed", costUsd: 0.2 })
    await writer.drain?.("sess_order")
    const seqs = readFileSync(seen.eventsPath, "utf8")
      .split("\n")
      .filter(l => l.trim() !== "")
      .map(l => (JSON.parse(l) as { seq: number }).seq)
    // The reserved sequence matches what the transcript itself stamps: dense,
    // no gap, no reuse — reserving it before the write does not disturb it.
    expect(seqs).toEqual([1, 2])
    const journal = journalRecords().map(r => r.transcriptSeq)
    expect(journal).toEqual([1, 2])
    await writer.close?.("sess_order")
  })
})
