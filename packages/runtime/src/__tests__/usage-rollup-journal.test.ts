/**
 * The usage rollup reads the local usage journal, falling back per session to
 * the durable transcript for history the journal has never seen. These tests
 * pin that both sources produce the exact same rollup on the same snapshots,
 * that the journal path does not open a covered session's transcript, and that
 * the reader deduplicates eventIds.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  appendUsageJournal,
  resetUsageJournalState,
  usageJournalPath,
} from "../accounts/usage-journal.js"
import { readUsageJournalSessions, resetUsageJournalReadCache } from "../accounts/usage-journal-read.js"
import { collectSessionSnapshots, collectTranscriptSnapshots } from "../accounts/usage-rollup-service.js"
import { rollupUsage, type UsageSnapshotRecord } from "../accounts/usage-rollup.js"
import type { SessionsRegistry } from "../sessions/types.js"

const NOW = Date.parse("2026-07-24T12:00:00.000Z")

type DescStub = {
  id: string
  kind: string
  accessProfile?: { profileRef: string }
  harness?: string
  adapterSlug?: string
  origin?: string
  sandboxId?: string
}

const DESCS: DescStub[] = [
  { id: "sess_a", kind: "agent-cli", accessProfile: { profileRef: "max" }, harness: "claude-code", origin: "ci:pr-review" },
  { id: "sess_b", kind: "agent-cli", accessProfile: { profileRef: "team" }, adapterSlug: "hermes", sandboxId: "sbx_1" },
  { id: "sess_c", kind: "agent-cli", accessProfile: { profileRef: "max" }, harness: "claude-code" },
]

const SNAPSHOTS: Record<string, UsageSnapshotRecord[]> = {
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
  it("matches the transcript rollup on the same snapshots without opening their transcripts", async () => {
    const transcriptRegistry = fakeRegistry(DESCS.slice(0, 2), SNAPSHOTS)
    const expected = rollupUsage(await collectTranscriptSnapshots(transcriptRegistry), {
      window: "7d",
      nowMs: NOW,
      byDay: true,
    })

    journalTheSnapshots(["sess_a", "sess_b"], DESCS)
    const journalRegistry = fakeRegistry(DESCS.slice(0, 2), SNAPSHOTS, {
      throwFor: new Set(["sess_a", "sess_b"]),
    })
    const actual = rollupUsage(await collectSessionSnapshots(journalRegistry), {
      window: "7d",
      nowMs: NOW,
      byDay: true,
    })

    expect(actual).toEqual(expected)
    expect(actual.sessionsConsidered).toBe(2)
    expect(actual.byType.map(e => e.type).sort()).toEqual(["ci", "sandbox"])
  })

  it("falls back to the transcript only for sessions the journal has never seen", async () => {
    journalTheSnapshots(["sess_a"], DESCS)
    const readIds: string[] = []
    const registry = fakeRegistry(DESCS, SNAPSHOTS, {
      readIds,
      throwFor: new Set(["sess_a"]),
    })
    const rollup = rollupUsage(await collectSessionSnapshots(registry), { window: "7d", nowMs: NOW })
    expect(rollup.sessionsConsidered).toBe(3)
    expect(readIds.sort()).toEqual(["sess_b", "sess_c"])
    expect(rollup.total.spentUsd).toBeCloseTo(1.75, 10)
  })

  it("applies the profile and subtree filters to journal sessions", async () => {
    journalTheSnapshots(["sess_a", "sess_b"], DESCS)
    const registry = fakeRegistry(DESCS.slice(0, 2), SNAPSHOTS, {
      throwFor: new Set(["sess_a", "sess_b"]),
    })
    expect((await collectSessionSnapshots(registry, { profileRef: "max" })).map(s => s.sessionId)).toEqual([
      "sess_a",
    ])
    expect(
      (await collectSessionSnapshots(registry, { onlyIds: new Set(["sess_b"]) })).map(s => s.sessionId),
    ).toEqual(["sess_b"])
  })

  it("deduplicates records by eventId and skips malformed lines", async () => {
    journalTheSnapshots(["sess_a"], DESCS)
    const dayFile = usageJournalPath(SNAPSHOTS.sess_a![0]!.ts)
    const firstLine = readFileSync(dayFile, "utf8").split("\n")[0]!
    appendFileSync(dayFile, `${firstLine}\n${firstLine}\n{not json\n`, "utf8")
    resetUsageJournalReadCache()
    const sessions = await readUsageJournalSessions()
    expect(sessions.get("sess_a")?.snapshots).toHaveLength(2)
  })
})
