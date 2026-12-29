/**
 * The usage journal: one append-only JSONL line per `usage_snapshot` write,
 * outside the per-session transcripts.
 *
 * These tests drive the real writer with a temp `AGENTPROTO_HOME`, so what they
 * assert is the file a later exporter would actually read: its name, its
 * fields, the money as decimal strings, the dense `seq`, and the failure
 * counter that keeps a broken journal visible instead of silent.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { chmodSync, statSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  appendBatchUsageJournal,
  appendUsageJournal,
  markUsageJournalComplete,
  resetUsageJournalState,
  setUsageJournalFsync,
  usageJournalCompleteThrough,
  USAGE_JOURNAL_SCHEMA,
  usageJournalHealth,
  usageJournalId,
  usageJournalPath,
} from "../accounts/usage-journal.js"
import { enrichRollupWithAccountCredits } from "../accounts/usage-rollup-service.js"
import { rollupUsage } from "../accounts/usage-rollup.js"
import { createTranscriptWriter } from "../transcripts/transcript-writer.js"
import type { SessionUsage } from "../accounts/usage.js"

// One test needs an fsync that throws: everything else delegates to the real
// `node:fs`, so this only changes the one failure it asks for.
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

const TS = "2026-07-24T12:34:56.789Z"
const DAY_FILE = "records-2026-07-24.jsonl"

let home: string
let prevHome: string | undefined

beforeEach(() => {
  prevHome = process.env.AGENTPROTO_HOME
  home = mkdtempSync(join(tmpdir(), "usage-journal-"))
  process.env.AGENTPROTO_HOME = home
  resetUsageJournalState()
})

afterEach(() => {
  resetUsageJournalState()
  if (prevHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevHome
  rmSync(home, { recursive: true, force: true })
})

const usage = (over: Partial<SessionUsage> = {}): SessionUsage => ({
  model: "claude-sonnet-4-5",
  costUsd: 18.421,
  paidCostUsd: 0,
  tokensIn: 1_200_000,
  tokensOut: 400_000,
  cacheReadTokens: 90_000,
  billing: "subscription",
  source: "adapter",
  ...over,
})

it.skipIf(process.platform === "win32").each(["session", "batch"])(
  "keeps usage journal files private after a %s append or rewrite",
  (kind) => {
    const append = () => {
      if (kind === "batch") appendBatchUsageJournal({ jobId: "job", ts: TS, usage: { costUsd: 1 } })
      else expect(appendUsageJournal({ sessionId: "sess_test", ts: TS, transcriptSeq: 1, usage: usage() })).toBe(true)
    }
    const records = usageJournalPath(TS)
    const marker = join(home, "usage", ".complete-through")
    const id = join(home, "usage", "journal-id")
    append()
    markUsageJournalComplete(TS)
    const firstModes = [records, marker, id].map(path => statSync(path).mode & 0o777)

    chmodSync(records, 0o644)
    chmodSync(marker, 0o644)
    append()
    markUsageJournalComplete(TS)
    expect(statSync(records).mode & 0o777).toBe(0o600)
    expect(statSync(marker).mode & 0o777).toBe(0o600)
    expect(firstModes).toEqual([0o600, 0o600, 0o600])
    expect(lines()).toHaveLength(2)
  },
)

const descriptor = {
  parentSessionId: "sess_parent",
  depth: 2,
  accessProfile: { profileRef: "team-primary" },
  harness: "claude-code",
  workspaceSlug: "default",
}

function lines(): string[] {
  const raw = readFileSync(join(home, "usage", DAY_FILE), "utf8")
  return raw.split("\n").filter(l => l.trim() !== "")
}

/** Lines of the only journal file present — for the writer test, whose `ts` is
 *  the real clock and so is not the fixed day above. */
function onlyJournalLines(): string[] {
  const files = readdirSync(join(home, "usage")).filter(n => /^records-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))
  expect(files).toHaveLength(1)
  return readFileSync(join(home, "usage", files[0]!), "utf8")
    .split("\n")
    .filter(l => l.trim() !== "")
}

describe("usage journal", () => {
  it("appends one record per snapshot to records-<date>.jsonl", () => {
    appendUsageJournal({ sessionId: "sess_a", transcriptSeq: 7, ts: TS, usage: usage(), descriptor })

    expect(lines()).toHaveLength(1)
    const record = JSON.parse(lines()[0]!) as Record<string, unknown>
    expect(record).toEqual({
      schema: USAGE_JOURNAL_SCHEMA,
      eventId: `${usageJournalId()}:sess_a:7`,
      seq: 1,
      ts: TS,
      transcriptSeq: 7,
      sessionId: "sess_a",
      parentSessionId: "sess_parent",
      depth: 2,
      account: "team-primary",
      harness: "claude-code",
      workspace: "default",
      model: "claude-sonnet-4-5",
      billing: "subscription",
      source: "adapter",
      usage: {
        costUsd: "18.421",
        paidCostUsd: "0.0",
        tokensIn: 1_200_000,
        tokensOut: 400_000,
        cacheReadTokens: 90_000,
      },
    })
  })

  it("writes money as plain decimal strings and keeps sub-microdollar amounts", () => {
    // A single cheap turn is a real amount: it must not round away to zero.
    appendUsageJournal({ sessionId: "s", transcriptSeq: 1, ts: TS, usage: usage({ costUsd: 1e-7 }) })

    const record = JSON.parse(lines()[0]!) as { usage: { costUsd: string } }
    expect(record.usage.costUsd).toBe("0.0000001")
    expect(record.usage.costUsd).not.toContain("e")
  })

  it("round-trips every double exactly, and never spells an amount exponentially", () => {
    // The encoder's contract: the string reads back as the SAME double, in
    // plain decimal notation — a ledger reader that only parses decimals must
    // never meet `1e-7` or `1e+21`.
    const cases: Array<{ value: number; exact: boolean }> = [
      { value: 0, exact: true },
      { value: 18, exact: true },
      { value: 18.421, exact: true },
      { value: 1e-7, exact: true },
      { value: 0.1 + 0.2, exact: true },
      { value: 0.12139080000000001, exact: true },
      { value: Number.MAX_SAFE_INTEGER, exact: true },
      { value: 1e21, exact: true },
      // Below 1e-20 no decimal form reads back as this double; it is written as
      // a plain zero rather than as `1e-21`.
      { value: 1e-21, exact: false },
    ]
    for (const { value, exact } of cases) {
      rmSync(usageJournalPath(TS), { force: true })
      resetUsageJournalState()
      appendUsageJournal({ sessionId: "s", transcriptSeq: 1, ts: TS, usage: usage({ costUsd: value }) })
      const record = JSON.parse(lines()[0]!) as { usage: { costUsd: string } }
      const written = record.usage.costUsd
      expect(written).not.toContain("e")
      expect(written).toContain(".")
      if (exact) expect(Number(written)).toBe(value)
      else expect(Number(written)).toBe(0)
    }
  })

  it("says whether the line really landed, and retracts the marker when it did not", () => {
    // The line reaches the file before the fsync, so `health.written` alone
    // cannot tell a durable append from a failed one: the return value can, and
    // the import depends on it not to re-stamp what the failure retracted.
    expect(appendUsageJournal({ sessionId: "s", transcriptSeq: 1, ts: TS, usage: usage() })).toBe(true)

    setUsageJournalFsync(true)
    try {
      markUsageJournalComplete(TS)
      expect(usageJournalCompleteThrough()).toBe(Date.parse(TS))
      fsFault.failFsyncOnce = true
      expect(appendUsageJournal({ sessionId: "s", transcriptSeq: 2, ts: TS, usage: usage() })).toBe(
        false,
      )
      expect(usageJournalHealth().failed).toBe(1)
      expect(usageJournalCompleteThrough()).toBeUndefined()
    } finally {
      setUsageJournalFsync(false)
    }
  })

  it("keeps the full cumulative activity, context and timing block", () => {
    appendUsageJournal({
      sessionId: "sess_full",
      transcriptSeq: 3,
      ts: TS,
      usage: usage({
        outputIncludesReasoning: true,
        textTokens: 350_000,
        genWallTokens: 120_000,
        genWallMs: 4_500,
        textWallTokens: 100_000,
        textWallMs: 3_000,
        reasoningWallTokens: 20_000,
        reasoningWallMs: 1_500,
        turns: 4,
        toolCalls: 9,
        durationMs: 60_000,
        contextSize: 200_000,
        contextUsed: 42_000,
      }),
    })

    const record = JSON.parse(lines()[0]!) as { usage: Record<string, unknown> }
    expect(record.usage).toMatchObject({
      costUsd: "18.421",
      paidCostUsd: "0.0",
      tokensIn: 1_200_000,
      tokensOut: 400_000,
      cacheReadTokens: 90_000,
      outputIncludesReasoning: true,
      textTokens: 350_000,
      genWallTokens: 120_000,
      genWallMs: 4_500,
      textWallTokens: 100_000,
      textWallMs: 3_000,
      reasoningWallTokens: 20_000,
      reasoningWallMs: 1_500,
      turns: 4,
      toolCalls: 9,
      durationMs: 60_000,
      contextSize: 200_000,
      contextUsed: 42_000,
    })
  })

  it("carries no text, no prompt and no key", () => {
    appendUsageJournal({
      sessionId: "sess_a",
      transcriptSeq: 1,
      ts: TS,
      usage: usage({ model: "m" }),
      descriptor,
    })

    const record = JSON.parse(lines()[0]!) as Record<string, unknown>
    expect(Object.keys(record).sort()).toEqual([
      "account",
      "billing",
      "depth",
      "eventId",
      "harness",
      "model",
      "parentSessionId",
      "schema",
      "seq",
      "sessionId",
      "source",
      "transcriptSeq",
      "ts",
      "usage",
      "workspace",
    ])
    expect(Object.keys(record.usage as object).sort()).toEqual([
      "cacheReadTokens",
      "costUsd",
      "paidCostUsd",
      "tokensIn",
      "tokensOut",
    ])
  })

  it("omits non-finite counters instead of serializing them as null", () => {
    appendUsageJournal({
      sessionId: "sess_nonfinite",
      transcriptSeq: 1,
      ts: TS,
      usage: usage({ tokensIn: Number.NaN, genWallMs: Number.POSITIVE_INFINITY }),
    })
    const record = JSON.parse(lines()[0]!) as { usage: Record<string, unknown> }
    expect(record.usage).not.toHaveProperty("tokensIn")
    expect(record.usage).not.toHaveProperty("genWallMs")
    expect(record.usage).toMatchObject({ costUsd: "18.421", tokensOut: 400_000 })
  })

  it("omits what it does not have instead of inventing it", () => {
    appendUsageJournal({ sessionId: "s", transcriptSeq: 1, ts: TS, usage: { source: "none" } })

    const record = JSON.parse(lines()[0]!) as Record<string, unknown>
    expect(record.usage).toEqual({})
    expect(record).not.toHaveProperty("account")
    expect(record).not.toHaveProperty("harness")
    expect(record).not.toHaveProperty("workspace")
    expect(record).not.toHaveProperty("model")
  })

  it("numbers records densely and continues after a restart", () => {
    appendUsageJournal({ sessionId: "a", transcriptSeq: 1, ts: TS, usage: usage() })
    appendUsageJournal({ sessionId: "b", transcriptSeq: 2, ts: TS, usage: usage() })
    expect(lines().map(l => (JSON.parse(l) as { seq: number }).seq)).toEqual([1, 2])

    // A fresh process seeds from the tail of the journal rather than from 1.
    resetUsageJournalState()
    appendUsageJournal({ sessionId: "c", transcriptSeq: 3, ts: TS, usage: usage() })
    expect(lines().map(l => (JSON.parse(l) as { seq: number }).seq)).toEqual([1, 2, 3])
  })

  it("keeps one installation id, created once and reused", () => {
    const first = usageJournalId()
    expect(readFileSync(join(home, "usage", "journal-id"), "utf8").trim()).toBe(first)

    // A long-lived process caches it; a restart re-reads the same file.
    resetUsageJournalState()
    expect(usageJournalId()).toBe(first)
    expect(readdirSync(join(home, "usage")).filter(n => n === "journal-id")).toHaveLength(1)
  })

  it("counts a failed append instead of throwing, and says why", () => {
    // A FILE where the journal directory must go: mkdir/append both fail.
    writeFileSync(join(home, "usage"), "not a directory")
    expect(() =>
      appendUsageJournal({ sessionId: "s", transcriptSeq: 1, ts: TS, usage: usage() }),
    ).not.toThrow()

    const health = usageJournalHealth()
    expect(health.written).toBe(0)
    expect(health.failed).toBe(1)
    expect(health.lastError).toBeTypeOf("string")
    expect(health.lastErrorAt).toBeTypeOf("string")
  })

  it("does not burn a seq on a failed append", () => {
    appendUsageJournal({ sessionId: "a", transcriptSeq: 1, ts: TS, usage: usage() })
    expect(lines().map(l => (JSON.parse(l) as { seq: number }).seq)).toEqual([1])

    // A day file that cannot be appended to: a directory where the file goes.
    mkdirSync(join(home, "usage", "records-2026-07-25.jsonl"))
    appendUsageJournal({
      sessionId: "b",
      transcriptSeq: 2,
      ts: "2026-07-25T00:00:00.000Z",
      usage: usage(),
    })
    expect(usageJournalHealth()).toMatchObject({ written: 1, failed: 1 })

    // The failure consumed no number: the next success is 2, not 3 — "dense"
    // survives an error.
    appendUsageJournal({ sessionId: "c", transcriptSeq: 3, ts: TS, usage: usage() })
    expect(lines().map(l => (JSON.parse(l) as { seq: number }).seq)).toEqual([1, 2])
  })

  it("repairs an empty journal-id instead of failing every append", () => {
    mkdirSync(join(home, "usage"), { recursive: true })
    writeFileSync(join(home, "usage", "journal-id"), "")

    const id = usageJournalId()
    expect(id).toMatch(/^jrn_/)
    expect(readFileSync(join(home, "usage", "journal-id"), "utf8").trim()).toBe(id)

    appendUsageJournal({ sessionId: "s", transcriptSeq: 1, ts: TS, usage: usage() })
    expect(usageJournalHealth()).toMatchObject({ written: 1, failed: 0 })
  })

  it("surfaces a failed append as journalHealth, and stays silent when healthy", async () => {
    const base = rollupUsage([], { window: "5h", nowMs: Date.parse(TS) })
    const deps = { loadProfiles: async () => [] }

    // Healthy journal: the rollup is untouched, byte for byte.
    const healthy = await enrichRollupWithAccountCredits(base, deps)
    expect(healthy).toEqual(base)
    expect(healthy).not.toHaveProperty("journalHealth")

    // One failed append, and the alarm rides on the next rollup.
    writeFileSync(join(home, "usage"), "not a directory")
    appendUsageJournal({ sessionId: "s", transcriptSeq: 1, ts: TS, usage: usage() })
    const alarmed = await enrichRollupWithAccountCredits(base, deps)
    expect(alarmed.journalHealth).toMatchObject({ failed: 1, written: 0 })
    expect(alarmed.journalHealth?.lastError).toBeTypeOf("string")
  })

  it("mirrors the transcript line the writer just wrote", async () => {
    const transcripts = join(home, "transcripts")
    const writer = createTranscriptWriter({ baseDir: transcripts })

    writer.recordUsageSnapshot("sess_w", usage(), descriptor as never)

    // Same ts, same transcript seq — the journal is a mirror, not a second
    // measurement. The journal line is already on disk (synchronous append);
    // the transcript has to finish its own stream first.
    const record = JSON.parse(onlyJournalLines()[0]!) as { ts: string; transcriptSeq: number }
    await writer.drain?.("sess_w")
    const transcript = readFileSync(join(transcripts, "sess_w", "events.jsonl"), "utf8")
      .split("\n")
      .filter(l => l.includes("usage_snapshot"))
      .map(l => JSON.parse(l) as { seq: number; ts: string })
    expect(transcript).toHaveLength(1)
    expect(record.transcriptSeq).toBe(transcript[0]!.seq)
    expect(record.ts).toBe(transcript[0]!.ts)

    await writer.close("sess_w")
    expect(usageJournalPath(record.ts)).toBe(join(home, "usage", `records-${record.ts.slice(0, 10)}.jsonl`))
  })
})
