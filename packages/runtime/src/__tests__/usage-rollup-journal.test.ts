/**
 * The usage rollup reads the local usage journal, falling back per session to
 * the durable transcript for history the journal has never seen. These tests
 * pin that both sources produce the exact same rollup on the same snapshots,
 * that the journal path does not open a covered session's transcript, and that
 * the reader deduplicates eventIds.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  appendUsageJournal,
  markUsageJournalComplete,
  resetUsageJournalState,
  USAGE_JOURNAL_SCHEMA_V1,
  usageJournalCompleteThrough,
  usageJournalId,
  usageJournalPath,
} from "../accounts/usage-journal.js"
import { readUsageJournalSessions, resetUsageJournalReadCache } from "../accounts/usage-journal-read.js"
import { collectSessionSnapshots, collectTranscriptSnapshots } from "../accounts/usage-rollup-service.js"
import { rollupUsage, type UsageSnapshotRecord } from "../accounts/usage-rollup.js"
import type { SessionsRegistry } from "../sessions/types.js"
import type { UsageBilling, UsageSource } from "../accounts/usage.js"

const NOW = Date.parse("2026-07-24T12:00:00.000Z")

type DescStub = {
  id: string
  kind: string
  accessProfile?: { profileRef: string }
  harness?: string
  adapterSlug?: string
  origin?: string
  sandboxId?: string
  startedAt?: string
}

const DESCS: DescStub[] = [
  { id: "sess_a", kind: "agent-cli", accessProfile: { profileRef: "max" }, harness: "claude-code", origin: "ci:pr-review" },
  { id: "sess_b", kind: "agent-cli", accessProfile: { profileRef: "team" }, adapterSlug: "hermes", sandboxId: "sbx_1" },
  { id: "sess_c", kind: "agent-cli", accessProfile: { profileRef: "max" }, harness: "claude-code" },
]

/** A journal fixture is a session snapshot, never a batch job's own line:
 *  its `source` is one the session writer can produce. */
type SessionSnapshotFixture = UsageSnapshotRecord & { source: UsageSource; billing?: UsageBilling }

const SNAPSHOTS: Record<string, SessionSnapshotFixture[]> = {
  sess_a: [
    {
      ts: "2026-07-20T00:00:00.000Z",
      costUsd: 0.5,
      paidCostUsd: 0.5,
      tokensIn: 1_000,
      tokensOut: 400,
      cacheReadTokens: 100,
      reasoningTokens: 50,
      outputIncludesReasoning: true,
      textTokens: 350,
      model: "claude-sonnet-4-5",
      billing: "api-key",
      source: "computed",
    },
    {
      ts: "2026-07-24T00:00:00.000Z",
      costUsd: 1.5,
      paidCostUsd: 1.5,
      tokensIn: 3_000,
      tokensOut: 1_200,
      cacheReadTokens: 300,
      reasoningTokens: 150,
      outputIncludesReasoning: true,
      textTokens: 1_050,
      model: "claude-sonnet-4-5",
      billing: "api-key",
      source: "computed",
    },
  ],
  sess_b: [
    {
      ts: "2026-07-23T00:00:00.000Z",
      tokensIn: 500,
      tokensOut: 200,
      model: "unknown-zzz",
      source: "no-pricing",
    },
    {
      ts: "2026-07-24T06:00:00.000Z",
      tokensIn: 900,
      tokensOut: 300,
      model: "unknown-zzz",
      source: "no-pricing",
    },
  ],
  sess_c: [
    {
      ts: "2026-07-24T03:00:00.000Z",
      costUsd: 0.25,
      tokensIn: 200,
      tokensOut: 80,
      model: "claude-sonnet-4-5",
      billing: "subscription",
      paidCostUsd: 0,
      source: "adapter",
    },
  ],
}

function fakeRegistry(
  descriptors: DescStub[],
  snapshots: Record<string, UsageSnapshotRecord[]>,
  opts?: { readIds?: string[]; throwFor?: Set<string>; baseDir?: string },
): SessionsRegistry {
  const baseDir = opts?.baseDir ?? mkdtempSync(join(tmpdir(), "usage-rollup-journal-"))
  return {
    list: () => descriptors,
    readUsageSnapshots: async (id: string) => {
      opts?.readIds?.push(id)
      if (opts?.throwFor?.has(id)) throw new Error(`unexpected transcript read for ${id}`)
      return snapshots[id] ?? []
    },
    transcriptBaseDir: baseDir,
  } as unknown as SessionsRegistry
}

/** A transcript base dir holding one recent (mtime = NOW) `events.jsonl` per
 *  id, so a windowed collect considers those sessions' transcripts. */
function recentTranscriptDir(ids: readonly string[]): string {
  const base = mkdtempSync(join(tmpdir(), "usage-rollup-journal-sessions-"))
  for (const id of ids) {
    mkdirSync(join(base, id), { recursive: true })
    const events = join(base, id, "events.jsonl")
    writeFileSync(events, "")
    const when = new Date(NOW)
    utimesSync(events, when, when)
  }
  return base
}

let home: string
let prevHome: string | undefined
let prevAgentprotoHome: string | undefined

beforeEach(() => {
  prevHome = process.env.HOME
  prevAgentprotoHome = process.env.AGENTPROTO_HOME
  home = mkdtempSync(join(tmpdir(), "usage-rollup-journal-home-"))
  process.env.AGENTPROTO_HOME = join(home, ".agentproto")
  resetUsageJournalState()
  resetUsageJournalReadCache()
})

afterEach(() => {
  resetUsageJournalState()
  resetUsageJournalReadCache()
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  if (prevAgentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prevAgentprotoHome
  rmSync(home, { recursive: true, force: true })
})

/** Mirror the given transcript snapshots into the journal exactly as the live
 *  writer would: same ts, same transcriptSeq, same attribution. */
function journalTheSnapshots(ids: readonly string[], descriptors: DescStub[]): void {
  for (const id of ids) {
    const desc = descriptors.find(d => d.id === id)!
    SNAPSHOTS[id]!.forEach((snap, i) => {
      const { ts, ...usage } = snap
      appendUsageJournal({
        sessionId: id,
        transcriptSeq: i + 1,
        ts,
        usage,
        descriptor: {
          ...(desc.accessProfile ? { accessProfile: desc.accessProfile } : {}),
          ...(desc.harness ? { harness: desc.harness } : {}),
          ...(desc.adapterSlug ? { adapterSlug: desc.adapterSlug } : {}),
        },
      })
    })
  }
}

describe("usage rollup from the journal", () => {
  it("matches the transcript rollup on the same snapshots while deduplicating the shared records", async () => {
    const transcriptRegistry = fakeRegistry(DESCS.slice(0, 2), SNAPSHOTS)
    const expected = rollupUsage(await collectTranscriptSnapshots(transcriptRegistry), {
      window: "7d",
      nowMs: NOW,
      byDay: true,
    })

    journalTheSnapshots(["sess_a", "sess_b"], DESCS)
    const readIds: string[] = []
    const journalRegistry = fakeRegistry(DESCS.slice(0, 2), SNAPSHOTS, { readIds })
    const merged = await collectSessionSnapshots(journalRegistry)
    const actual = rollupUsage(merged, { window: "7d", nowMs: NOW, byDay: true })

    expect(actual).toEqual(expected)
    expect(actual.sessionsConsidered).toBe(2)
    expect(actual.byType.map(e => e.type).sort()).toEqual(["ci", "sandbox"])
    // Both sources are read and one snapshot is kept per timestamp.
    expect(readIds.sort()).toEqual(["sess_a", "sess_b"])
    expect(merged.find(s => s.sessionId === "sess_a")?.snapshots).toHaveLength(2)
  })

  it("keeps a session's pre-journal baseline so only the in-window delta counts", async () => {
    const tsBaseline = "2026-07-10T00:00:00.000Z"
    const tsLatest = "2026-07-24T00:00:00.000Z"
    const descriptors: DescStub[] = [{ id: "sess_mixed", kind: "agent-cli", accessProfile: { profileRef: "max" } }]
    const transcriptSnapshots = {
      sess_mixed: [
        { ts: tsBaseline, costUsd: 10, tokensIn: 1_000, tokensOut: 500, source: "computed" },
        { ts: tsLatest, costUsd: 11, tokensIn: 1_100, tokensOut: 550, source: "computed" },
      ],
    } satisfies Record<string, UsageSnapshotRecord[]>
    // The journal starts mid-session: only the latest snapshot exists there.
    appendUsageJournal({
      sessionId: "sess_mixed",
      transcriptSeq: 9,
      ts: tsLatest,
      usage: { costUsd: 11, tokensIn: 1_100, tokensOut: 550, source: "computed" },
      descriptor: { accessProfile: { profileRef: "max" } },
    })
    const registry = fakeRegistry(descriptors, transcriptSnapshots)
    const sessions = await collectSessionSnapshots(registry)
    expect(sessions[0]?.snapshots.map(s => s.ts)).toEqual([tsBaseline, tsLatest])
    const rollup = rollupUsage(sessions, { window: "7d", nowMs: NOW })
    expect(rollup.total.spentUsd).toBeCloseTo(1, 10)
    expect(rollup.total.tokensIn).toBe(100)
  })

  it("keeps a journal-only snapshot the transcript does not have yet", async () => {
    const tsBaseline = "2026-07-10T00:00:00.000Z"
    const tsLatest = "2026-07-24T00:00:00.000Z"
    const descriptors: DescStub[] = [{ id: "sess_union", kind: "agent-cli" }]
    const transcriptSnapshots = {
      sess_union: [{ ts: tsBaseline, costUsd: 10, source: "computed" }],
    } satisfies Record<string, UsageSnapshotRecord[]>
    appendUsageJournal({
      sessionId: "sess_union",
      transcriptSeq: 9,
      ts: tsLatest,
      usage: { costUsd: 10.5, source: "computed" },
    })
    const rollup = rollupUsage(await collectSessionSnapshots(fakeRegistry(descriptors, transcriptSnapshots)), {
      window: "7d",
      nowMs: NOW,
    })
    expect(rollup.total.spentUsd).toBeCloseTo(0.5, 10)
  })

  it("still counts sessions the journal has never seen from their transcripts", async () => {
    journalTheSnapshots(["sess_a"], DESCS)
    const readIds: string[] = []
    const registry = fakeRegistry(DESCS, SNAPSHOTS, { readIds })
    const rollup = rollupUsage(await collectSessionSnapshots(registry), { window: "7d", nowMs: NOW })
    expect(rollup.sessionsConsidered).toBe(3)
    expect(readIds.sort()).toEqual(["sess_a", "sess_b", "sess_c"])
    expect(rollup.total.spentUsd).toBeCloseTo(1.75, 10)
  })

  it("applies the profile and subtree filters to journal sessions", async () => {
    journalTheSnapshots(["sess_a", "sess_b"], DESCS)
    const registry = fakeRegistry(DESCS.slice(0, 2), SNAPSHOTS)
    expect((await collectSessionSnapshots(registry, { profileRef: "max" })).map(s => s.sessionId)).toEqual([
      "sess_a",
    ])
    expect(
      (await collectSessionSnapshots(registry, { onlyIds: new Set(["sess_b"]) })).map(s => s.sessionId),
    ).toEqual(["sess_b"])
  })

  it("never aliases a journal access-slot account to profileRef without a descriptor", async () => {
    appendUsageJournal({
      sessionId: "sess_slot",
      transcriptSeq: 1,
      ts: "2026-07-24T00:00:00.000Z",
      usage: { costUsd: 1, source: "computed" },
      descriptor: { accessSlot: "slot-only" },
    })
    const registry = fakeRegistry([{ id: "sess_slot", kind: "agent-cli" }], {})
    const sessions = await collectSessionSnapshots(registry)
    expect(sessions[0]?.profileRef).toBeUndefined()
    const rollup = rollupUsage(sessions, { window: "7d", nowMs: NOW })
    expect(rollup.byProfile.map(e => e.profileRef)).toEqual(["unknown"])
  })

  /** A record as the PREVIOUS journal version wrote it: money at twelve
   *  decimals, which cannot reproduce the transcript's double. */
  function legacyRecord(
    sessionId: string,
    seq: number,
    ts: string,
    usage: { costUsd?: string; paidCostUsd?: string; tokensIn?: number; tokensOut?: number },
  ): void {
    const line = {
      schema: USAGE_JOURNAL_SCHEMA_V1,
      eventId: `${usageJournalId()}:${sessionId}:${seq}`,
      seq,
      ts,
      transcriptSeq: seq,
      sessionId,
      source: "computed",
      usage,
    }
    appendFileSync(usageJournalPath(ts), `${JSON.stringify(line)}\n`, "utf8")
  }

  it("serves a window from the journal alone when its records are the exact projection", async () => {
    markUsageJournalComplete("2026-07-25T00:00:00.000Z")
    journalTheSnapshots(["sess_a"], DESCS)
    const base = recentTranscriptDir(["sess_a"])
    try {
      const sinceMs = NOW - 24 * 60 * 60 * 1000
      const transcriptOnly = rollupUsage(
        await collectTranscriptSnapshots(fakeRegistry(DESCS.slice(0, 1), SNAPSHOTS, { baseDir: base }), {
          sinceMs,
        }),
        { window: "1d", nowMs: NOW },
      )
      const readIds: string[] = []
      const merged = await collectSessionSnapshots(
        fakeRegistry(DESCS.slice(0, 1), SNAPSHOTS, { baseDir: base, readIds }),
        { sinceMs },
      )
      // No transcript was opened, and the numbers are the transcript's.
      expect(readIds).toEqual([])
      expect(rollupUsage(merged, { window: "1d", nowMs: NOW })).toEqual(transcriptOnly)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("keeps the transcript until a complete import has proved the journal whole", async () => {
    // Exact records, a pre-window baseline in hand — everything but the marker
    // that says the journal holds every snapshot that existed. Without it the
    // reader cannot know what it is missing, so the transcript stays the source.
    journalTheSnapshots(["sess_a"], DESCS)
    expect(usageJournalCompleteThrough()).toBeUndefined()
    const base = recentTranscriptDir(["sess_a"])
    try {
      const readIds: string[] = []
      const out = await collectSessionSnapshots(
        fakeRegistry(DESCS.slice(0, 1), SNAPSHOTS, { baseDir: base, readIds }),
        { sinceMs: NOW - 24 * 60 * 60 * 1000 },
      )
      expect(readIds).toEqual(["sess_a"])
      expect(out.map(s => s.sessionId)).toEqual(["sess_a"])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("falls back to the transcript for a session whose journal records are the older version", async () => {
    legacyRecord("sess_v1", 1, "2026-07-20T00:00:00.000Z", { costUsd: "0.1213908", tokensIn: 10 })
    legacyRecord("sess_v1", 2, "2026-07-24T00:00:00.000Z", { costUsd: "1.5", tokensIn: 30 })
    const base = recentTranscriptDir(["sess_v1"])
    try {
      const readIds: string[] = []
      const out = await collectSessionSnapshots(
        fakeRegistry(
          [{ id: "sess_v1", kind: "agent-cli" }],
          {
            sess_v1: [
              // The transcript carries the digits the journal dropped.
              { ts: "2026-07-20T00:00:00.000Z", costUsd: 0.12139080000000001, tokensIn: 10, source: "computed" },
              { ts: "2026-07-24T00:00:00.000Z", costUsd: 1.5, tokensIn: 30, source: "computed" },
            ],
          },
          { baseDir: base, readIds },
        ),
        { sinceMs: NOW - 24 * 60 * 60 * 1000 },
      )
      expect(readIds).toEqual(["sess_v1"])
      expect(out[0]?.snapshots[0]?.costUsd).toBe(0.12139080000000001)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("serves a session that started after the journal did, even with no pre-window record", async () => {
    // sess_older gives the journal its oldest record; sess_new starts after it
    // and has no snapshot before the window, so its baseline is legitimately 0.
    markUsageJournalComplete("2026-07-25T00:00:00.000Z")
    journalTheSnapshots(["sess_a"], DESCS)
    appendUsageJournal({
      sessionId: "sess_new",
      transcriptSeq: 1,
      ts: "2026-07-24T00:00:00.000Z",
      usage: { costUsd: 2, tokensIn: 100, source: "computed" },
    })
    const base = recentTranscriptDir(["sess_new"])
    try {
      const descriptors: DescStub[] = [
        { id: "sess_new", kind: "agent-cli", startedAt: "2026-07-23T00:00:00.000Z" },
      ]
      const snapshots = {
        sess_new: [{ ts: "2026-07-24T00:00:00.000Z", costUsd: 2, tokensIn: 100, source: "computed" as const }],
      }
      const readIds: string[] = []
      const out = await collectSessionSnapshots(
        fakeRegistry(descriptors, snapshots, { baseDir: base, readIds }),
        { sinceMs: NOW - 24 * 60 * 60 * 1000 },
      )
      expect(readIds).toEqual([])
      const only = out.filter(s => s.sessionId === "sess_new")
      expect(rollupUsage(only, { window: "1d", nowMs: NOW }).total.spentUsd).toBeCloseTo(2, 10)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("keeps the transcript when the journal's oldest record sits exactly at the window start", async () => {
    // The reducer's baseline is the last snapshot STRICTLY before the window
    // start; a snapshot AT the start is the first in-window one. Serving this
    // session would hand the reducer no baseline and count its whole cumulative
    // amount as in-window spend — so equality is not enough, only "older".
    const sinceMs = NOW - 24 * 60 * 60 * 1000
    const atStart = new Date(sinceMs).toISOString()
    const before = new Date(sinceMs - 60 * 60 * 1000).toISOString()
    const snapshots: Record<string, UsageSnapshotRecord[]> = {
      sess_edge: [
        { ts: before, costUsd: 1, tokensIn: 1_000, tokensOut: 100, source: "computed" },
        { ts: atStart, costUsd: 2, tokensIn: 2_000, tokensOut: 200, source: "computed" },
      ],
    }
    const desc: DescStub = { id: "sess_edge", kind: "agent-cli" }
    markUsageJournalComplete("2026-07-25T00:00:00.000Z")
    // Only the record AT the window start is journaled: the transcript's older
    // baseline is exactly what the journal would be missing.
    appendUsageJournal({
      sessionId: "sess_edge",
      transcriptSeq: 2,
      ts: atStart,
      usage: { source: "computed", costUsd: 2, tokensIn: 2_000, tokensOut: 200 },
    })
    const base = recentTranscriptDir(["sess_edge"])
    try {
      const transcriptOnly = rollupUsage(
        await collectTranscriptSnapshots(fakeRegistry([desc], snapshots, { baseDir: base }), { sinceMs }),
        { window: "1d", nowMs: NOW },
      )
      const readIds: string[] = []
      const merged = await collectSessionSnapshots(
        fakeRegistry([desc], snapshots, { baseDir: base, readIds }),
        { sinceMs },
      )
      expect(readIds).toEqual(["sess_edge"])
      expect(rollupUsage(merged, { window: "1d", nowMs: NOW })).toEqual(transcriptOnly)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("keeps the transcript for a session that predates the journal and has no pre-window record", async () => {
    // The journal starts with sess_a at 07-20; a session that STARTED before
    // that and only shows up inside the window cannot prove its own baseline.
    markUsageJournalComplete("2026-07-25T00:00:00.000Z")
    journalTheSnapshots(["sess_a"], DESCS)
    appendUsageJournal({
      sessionId: "sess_pre",
      transcriptSeq: 9,
      ts: "2026-07-24T00:00:00.000Z",
      usage: { costUsd: 5, source: "computed" },
    })
    const base = recentTranscriptDir(["sess_pre"])
    try {
      const descriptors: DescStub[] = [
        { id: "sess_pre", kind: "agent-cli", startedAt: "2026-07-01T00:00:00.000Z" },
      ]
      const snapshots = {
        sess_pre: [
          { ts: "2026-07-10T00:00:00.000Z", costUsd: 4, source: "computed" as const },
          { ts: "2026-07-24T00:00:00.000Z", costUsd: 5, source: "computed" as const },
        ],
      }
      const readIds: string[] = []
      const out = await collectSessionSnapshots(
        fakeRegistry(descriptors, snapshots, { baseDir: base, readIds }),
        { sinceMs: NOW - 24 * 60 * 60 * 1000 },
      )
      expect(readIds).toEqual(["sess_pre"])
      // The pre-window baseline came from the transcript, so the delta is 1.
      const only = out.filter(s => s.sessionId === "sess_pre")
      expect(rollupUsage(only, { window: "1d", nowMs: NOW }).total.spentUsd).toBeCloseTo(1, 10)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("projects every counter the writer mirrors, so a served session is not thinner", async () => {
    appendUsageJournal({
      sessionId: "sess_counters",
      transcriptSeq: 1,
      ts: "2026-07-24T00:00:00.000Z",
      usage: {
        costUsd: 0.5,
        tokensIn: 10,
        tokensOut: 20,
        turns: 3,
        toolCalls: 5,
        durationMs: 1_500,
        contextSize: 200_000,
        contextUsed: 12_345,
        source: "computed",
      },
    })
    const { sessions } = await readUsageJournalSessions()
    expect(sessions.get("sess_counters")?.snapshots[0]).toMatchObject({
      turns: 3,
      toolCalls: 5,
      durationMs: 1_500,
      contextSize: 200_000,
      contextUsed: 12_345,
      costUsd: 0.5,
      tokensIn: 10,
      tokensOut: 20,
    })
  })

  it("keeps the transcript when the journal holds a torn line", async () => {
    // A killed write leaves a half line. Skipping it silently would hide a lost
    // record behind the completeness claim, so a torn line makes the journal
    // unfit to serve alone — whatever the marker says.
    markUsageJournalComplete("2026-07-25T00:00:00.000Z")
    journalTheSnapshots(["sess_a"], DESCS)
    appendFileSync(usageJournalPath("2026-07-20T00:00:00.000Z"), '{"schema":"agentproto/usage/v2","eventId":"tor', "utf8")
    resetUsageJournalReadCache()
    const base = recentTranscriptDir(["sess_a"])
    try {
      const readIds: string[] = []
      await collectSessionSnapshots(
        fakeRegistry(DESCS.slice(0, 1), SNAPSHOTS, { baseDir: base, readIds }),
        { sinceMs: NOW - 24 * 60 * 60 * 1000 },
      )
      expect(readIds).toEqual(["sess_a"])
      expect((await readUsageJournalSessions()).skipped).toBe(1)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("deduplicates records by eventId and skips malformed lines", async () => {
    journalTheSnapshots(["sess_a"], DESCS)
    const dayFile = usageJournalPath(SNAPSHOTS.sess_a![0]!.ts)
    const firstLine = readFileSync(dayFile, "utf8").split("\n")[0]!
    appendFileSync(dayFile, `${firstLine}\n${firstLine}\n{not json\n`, "utf8")
    resetUsageJournalReadCache()
    const { sessions } = await readUsageJournalSessions()
    expect(sessions.get("sess_a")?.snapshots).toHaveLength(2)
  })
})
