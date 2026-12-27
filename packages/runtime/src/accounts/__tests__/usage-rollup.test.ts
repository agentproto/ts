import { describe, expect, it } from "vitest"
import {
  deriveSessionType,
  parseWindow,
  rollupUsage,
  type SessionSnapshots,
  type UsageSnapshotRecord,
} from "../usage-rollup.js"
import { deriveSessionType as sharedDeriveSessionType } from "../../sessions/session-type.js"

// A fixed injected clock — no Date.now anywhere. All snapshot timestamps are
// expressed relative to this instant.
const NOW = Date.parse("2026-07-24T12:00:00.000Z")
const HOUR = 3_600_000

/** ISO timestamp `hoursAgo` hours before NOW. */
function ago(hoursAgo: number): string {
  return new Date(NOW - hoursAgo * HOUR).toISOString()
}

function snap(
  ts: string,
  fields: Partial<Omit<UsageSnapshotRecord, "ts" | "source">> & {
    source?: UsageSnapshotRecord["source"]
  } = {},
): UsageSnapshotRecord {
  const { source = "computed", ...rest } = fields
  return { ts, source, ...rest }
}

describe("parseWindow", () => {
  it("parses shorthand units", () => {
    expect(parseWindow("5h")).toEqual({ ms: 5 * HOUR })
    expect(parseWindow("7d")).toEqual({ ms: 7 * 86_400_000 })
    expect(parseWindow("30m")).toEqual({ ms: 30 * 60_000 })
    expect(parseWindow("2w")).toEqual({ ms: 2 * 604_800_000 })
    expect(parseWindow("45s")).toEqual({ ms: 45 * 1_000 })
  })

  it("parses ISO-8601 durations", () => {
    expect(parseWindow("PT5H")).toEqual({ ms: 5 * HOUR })
    expect(parseWindow("P7D")).toEqual({ ms: 7 * 86_400_000 })
    expect(parseWindow("PT30M")).toEqual({ ms: 30 * 60_000 })
    expect(parseWindow("P1DT12H")).toEqual({ ms: 86_400_000 + 12 * HOUR })
    expect(parseWindow("P2W")).toEqual({ ms: 2 * 604_800_000 })
    expect(parseWindow("PT90S")).toEqual({ ms: 90 * 1_000 })
  })

  it("rejects unparseable and non-positive input", () => {
    for (const bad of ["", "  ", "abc", "5", "5x", "h5", "-3h", "0h", "P", "PT", "P0D", "5.5h", "1hh"]) {
      expect(parseWindow(bad)).toHaveProperty("error")
    }
  })
})

describe("rollupUsage", () => {
  it("(a) cumulative snapshots do NOT double-count", () => {
    // Three growing snapshots, all in-window, no pre-window baseline.
    // Window spend must be latest − baseline(0) = 0.06, NOT the sum 0.10.
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "s1",
        profileRef: "p1",
        harness: "claude-code",
        snapshots: [
          snap(ago(3), { costUsd: 0.01, tokensIn: 100, tokensOut: 50, model: "m1" }),
          snap(ago(2), { costUsd: 0.03, tokensIn: 300, tokensOut: 150, model: "m1" }),
          snap(ago(1), { costUsd: 0.06, tokensIn: 600, tokensOut: 300, model: "m1" }),
        ],
      },
    ]
    const r = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(r.total.spentUsd).toBeCloseTo(0.06, 10)
    expect(r.total.tokensIn).toBe(600)
    expect(r.total.tokensOut).toBe(300)
    expect(r.total.unpricedTokens).toBe(0)
    expect(r.sessionsConsidered).toBe(1)
    expect(r.basis).toBe("local-estimate")
    expect(r.window).toBe("5h")
    expect(r.windowMs).toBe(5 * HOUR)
    expect(r.now).toBe(new Date(NOW).toISOString())
    expect(r.windowStart).toBe(new Date(NOW - 5 * HOUR).toISOString())
  })

  it("(b) a pre-window snapshot is the baseline and is not itself counted", () => {
    // Baseline at 6h ago (before the 5h window); two in-window snapshots.
    // Spend = latest(0.10) − baseline(0.04) = 0.06.
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "s1",
        profileRef: "p1",
        harness: "claude-code",
        snapshots: [
          snap(ago(6), { costUsd: 0.04, tokensIn: 400, tokensOut: 200, model: "m1" }),
          snap(ago(3), { costUsd: 0.07, tokensIn: 700, tokensOut: 350, model: "m1" }),
          snap(ago(1), { costUsd: 0.1, tokensIn: 1000, tokensOut: 500, model: "m1" }),
        ],
      },
    ]
    const r = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(r.total.spentUsd).toBeCloseTo(0.06, 10)
    expect(r.total.tokensIn).toBe(600)
    expect(r.total.tokensOut).toBe(300)
    expect(r.sessionsConsidered).toBe(1)
  })

  it("(c) unpriced (no-pricing) session adds 0 dollars and tokens to unpricedTokens", () => {
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "s1",
        profileRef: "p1",
        harness: "gemini",
        snapshots: [
          snap(ago(3), { tokensIn: 100, tokensOut: 50, model: "m-unpriced", source: "no-pricing" }),
          snap(ago(1), { tokensIn: 400, tokensOut: 200, model: "m-unpriced", source: "no-pricing" }),
        ],
      },
    ]
    const r = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(r.total.spentUsd).toBe(0)
    expect(r.total.tokensIn).toBe(0)
    expect(r.total.tokensOut).toBe(0)
    expect(r.total.unpricedTokens).toBe(600) // (400−0)+(200−0)
    expect(r.sessionsConsidered).toBe(1)
    expect(r.byProfile).toEqual([
      { profileRef: "p1", spentUsd: 0, tokensIn: 0, tokensOut: 0, unpricedTokens: 600 },
    ])
  })

  it("(c') source:none also routes tokens to unpricedTokens with 0 dollars", () => {
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "s1",
        snapshots: [snap(ago(1), { tokensIn: 10, tokensOut: 5, source: "none" })],
      },
    ]
    const r = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(r.total.spentUsd).toBe(0)
    expect(r.total.unpricedTokens).toBe(15)
  })

  it("(d) empty window → all-zero buckets, sessionsConsidered:0", () => {
    // The only snapshots are older than the window.
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "s1",
        profileRef: "p1",
        snapshots: [
          snap(ago(20), { costUsd: 0.5, tokensIn: 100, tokensOut: 50, model: "m1" }),
          snap(ago(10), { costUsd: 0.9, tokensIn: 200, tokensOut: 100, model: "m1" }),
        ],
      },
    ]
    const r = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(r.total).toEqual({ spentUsd: 0, tokensIn: 0, tokensOut: 0, unpricedTokens: 0 })
    expect(r.sessionsConsidered).toBe(0)
    expect(r.byProfile).toEqual([])
    expect(r.byModel).toEqual([])
    expect(r.byHarness).toEqual([])
  })

  it("(e) parseWindow errors throw from rollupUsage", () => {
    expect(() => rollupUsage([], { window: "nonsense", nowMs: NOW })).toThrow(/invalid window/)
    expect(() => rollupUsage([], { window: "0h", nowMs: NOW })).toThrow(/invalid window/)
  })

  it("(e2) groups by derived session type (byType partitions total like byHarness)", () => {
    const sessions: SessionSnapshots[] = [
      { sessionId: "l", type: "local", snapshots: [snap(ago(1), { costUsd: 0.02 })] },
      { sessionId: "s", type: "sandbox", snapshots: [snap(ago(1), { costUsd: 0.05 })] },
      { sessionId: "c1", type: "ci", snapshots: [snap(ago(1), { costUsd: 0.03 })] },
      { sessionId: "c2", type: "ci", snapshots: [snap(ago(1), { costUsd: 0.01 })] },
    ]
    const r = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(r.byType.map(b => b.type)).toEqual(["sandbox", "ci", "local"])
    expect(r.byType.find(b => b.type === "ci")?.spentUsd).toBeCloseTo(0.04, 10)
    expect(r.byType.reduce((a, b) => a + b.spentUsd, 0)).toBeCloseTo(r.total.spentUsd, 10)
  })

  it("(e3) a session without a type defaults to local", () => {
    const r = rollupUsage(
      [
        {
          sessionId: "s",
          snapshots: [snap(ago(1), { costUsd: 0.01, tokensIn: 10, tokensOut: 5 })],
        },
      ],
      { window: "5h", nowMs: NOW },
    )
    expect(r.byType).toEqual([
      { type: "local", spentUsd: 0.01, tokensIn: 10, tokensOut: 5, unpricedTokens: 0 },
    ])
  })

  it("(f) grouping — 2 profiles × 2 models sum correctly; total = Σ of each by* array", () => {
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "s1",
        profileRef: "p1",
        harness: "claude-code",
        snapshots: [snap(ago(1), { costUsd: 0.02, tokensIn: 200, tokensOut: 100, model: "mA" })],
      },
      {
        sessionId: "s2",
        profileRef: "p1",
        harness: "claude-code",
        snapshots: [snap(ago(1), { costUsd: 0.05, tokensIn: 500, tokensOut: 250, model: "mB" })],
      },
      {
        sessionId: "s3",
        profileRef: "p2",
        harness: "codex",
        snapshots: [snap(ago(1), { costUsd: 0.1, tokensIn: 1000, tokensOut: 500, model: "mA" })],
      },
      {
        sessionId: "s4",
        profileRef: "p2",
        harness: "codex",
        snapshots: [snap(ago(1), { costUsd: 0.03, tokensIn: 300, tokensOut: 150, model: "mB" })],
      },
    ]
    const r = rollupUsage(sessions, { window: "5h", nowMs: NOW })

    expect(r.total.spentUsd).toBeCloseTo(0.2, 10)
    expect(r.total.tokensIn).toBe(2000)
    expect(r.total.tokensOut).toBe(1000)
    expect(r.sessionsConsidered).toBe(4)

    // Grouped by profile: p1 = 0.07, p2 = 0.13. Sorted spentUsd desc.
    expect(r.byProfile.map(b => b.profileRef)).toEqual(["p2", "p1"])
    expect(r.byProfile.find(b => b.profileRef === "p1")?.spentUsd).toBeCloseTo(0.07, 10)
    expect(r.byProfile.find(b => b.profileRef === "p2")?.spentUsd).toBeCloseTo(0.13, 10)

    // Grouped by model: mA = 0.12, mB = 0.08.
    expect(r.byModel.find(b => b.model === "mA")?.spentUsd).toBeCloseTo(0.12, 10)
    expect(r.byModel.find(b => b.model === "mB")?.spentUsd).toBeCloseTo(0.08, 10)

    // Grouped by harness: claude-code = 0.07, codex = 0.13.
    expect(r.byHarness.find(b => b.harness === "codex")?.spentUsd).toBeCloseTo(0.13, 10)
    expect(r.byHarness.find(b => b.harness === "claude-code")?.spentUsd).toBeCloseTo(0.07, 10)

    // total == Σ of each by* array (every axis partitions the same buckets).
    const sum = (arr: Array<{ spentUsd: number; tokensIn: number; tokensOut: number; unpricedTokens: number }>) => ({
      spentUsd: arr.reduce((a, b) => a + b.spentUsd, 0),
      tokensIn: arr.reduce((a, b) => a + b.tokensIn, 0),
      tokensOut: arr.reduce((a, b) => a + b.tokensOut, 0),
      unpricedTokens: arr.reduce((a, b) => a + b.unpricedTokens, 0),
    })
    for (const axis of [r.byProfile, r.byModel, r.byHarness, r.byType]) {
      const s = sum(axis)
      expect(s.spentUsd).toBeCloseTo(r.total.spentUsd, 10)
      expect(s.tokensIn).toBe(r.total.tokensIn)
      expect(s.tokensOut).toBe(r.total.tokensOut)
      expect(s.unpricedTokens).toBe(r.total.unpricedTokens)
    }
  })

  it("(g) negative delta (non-monotonic cumulative anomaly) is clamped to 0", () => {
    // Pre-window baseline (8h ago, outside the 5h window) is HIGHER than the
    // latest in-window snapshot — a corrupt/reset cumulative counter. The
    // negative delta must clamp to 0, never subtract from the total.
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "s1",
        profileRef: "p1",
        harness: "claude-code",
        snapshots: [
          snap(ago(8), { costUsd: 0.5, tokensIn: 5000, tokensOut: 2500, model: "m1" }),
          snap(ago(1), { costUsd: 0.2, tokensIn: 2000, tokensOut: 1000, model: "m1" }),
        ],
      },
    ]
    const r = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(r.total.spentUsd).toBe(0)
    expect(r.total.tokensIn).toBe(0)
    expect(r.total.tokensOut).toBe(0)
    expect(r.sessionsConsidered).toBe(1)
  })

  it("attribution keys default to 'unknown' when absent", () => {
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "s1",
        snapshots: [snap(ago(1), { costUsd: 0.01, tokensIn: 10, tokensOut: 5 })], // no model/profile/harness
      },
    ]
    const r = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(r.byProfile).toEqual([
      { profileRef: "unknown", spentUsd: 0.01, tokensIn: 10, tokensOut: 5, unpricedTokens: 0 },
    ])
    expect(r.byModel[0]?.model).toBe("unknown")
    expect(r.byHarness[0]?.harness).toBe("unknown")
  })

  it("boundary: a snapshot exactly at windowStart is in-window (baseline), inclusive [start, now]", () => {
    // Snapshot exactly at windowStart counts as in-window (>=), so it becomes
    // the baseline-less first in-window point; a later snapshot yields the delta.
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "s1",
        profileRef: "p1",
        snapshots: [
          snap(new Date(NOW - 5 * HOUR).toISOString(), { costUsd: 0.02, tokensIn: 200, tokensOut: 100, model: "m1" }),
          snap(ago(1), { costUsd: 0.05, tokensIn: 500, tokensOut: 250, model: "m1" }),
        ],
      },
    ]
    const r = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    // Both in-window, no pre-window baseline → delta = latest − 0 = 0.05.
    expect(r.total.spentUsd).toBeCloseTo(0.05, 10)
    expect(r.total.tokensIn).toBe(500)
  })

  it("rolls the cache split up as a window delta, like the other counters", () => {
    // Cumulative cache counters (pin 1): the window's value is
    // latest-in-window − baseline, NOT the sum of the snapshots.
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "s1",
        profileRef: "p1",
        harness: "claude-code",
        snapshots: [
          snap(ago(8), {
            costUsd: 0.5,
            tokensIn: 5000,
            tokensOut: 2500,
            cacheReadTokens: 1000,
            cacheWriteTokens: 200,
            reasoningTokens: 50,
            model: "m1",
          }),
          snap(ago(1), {
            costUsd: 0.9,
            tokensIn: 9000,
            tokensOut: 4500,
            cacheReadTokens: 4000,
            cacheWriteTokens: 600,
            reasoningTokens: 150,
            model: "m1",
          }),
        ],
      },
    ]
    const r = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    // Baseline is the 8h-ago snapshot (outside the window) → deltas.
    expect(r.total.cacheReadTokens).toBe(3000)
    expect(r.total.cacheWriteTokens).toBe(400)
    expect(r.total.reasoningTokens).toBe(100)
    // The per-attribution buckets carry the same split.
    expect(r.byProfile[0]?.cacheReadTokens).toBe(3000)
    expect(r.byModel[0]?.cacheWriteTokens).toBe(400)
    expect(r.byHarness[0]?.reasoningTokens).toBe(100)
  })

  it("a session with no cache split leaves the bucket field ABSENT, never 0", () => {
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "s1",
        snapshots: [snap(ago(1), { costUsd: 0.02, tokensIn: 200, tokensOut: 100 })],
      },
    ]
    const r = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(r.total.cacheReadTokens).toBeUndefined()
    expect(r.total.cacheWriteTokens).toBeUndefined()
    expect(r.total.reasoningTokens).toBeUndefined()
    // …and a bucket that never saw one doesn't carry the key at all.
    expect("cacheReadTokens" in r.total).toBe(false)
  })

  it("sums the cache split across sessions, and skips the sessions that report none", () => {
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "s1",
        profileRef: "p1",
        snapshots: [
          snap(ago(1), {
            costUsd: 0.02,
            tokensIn: 200,
            tokensOut: 100,
            cacheReadTokens: 1000,
            cacheWriteTokens: 100,
          }),
        ],
      },
      {
        sessionId: "s2",
        profileRef: "p1",
        snapshots: [snap(ago(1), { costUsd: 0.03, tokensIn: 300, tokensOut: 150 })],
      },
    ]
    const r = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(r.total.cacheReadTokens).toBe(1000)
    expect(r.total.cacheWriteTokens).toBe(100)
    expect(r.total.reasoningTokens).toBeUndefined()
    expect(r.byProfile[0]?.cacheReadTokens).toBe(1000)
  })

  it("clamps a non-monotonic cache counter to 0 (never a negative total)", () => {
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "s1",
        snapshots: [
          snap(ago(8), { costUsd: 0.5, tokensIn: 5000, tokensOut: 2500, cacheReadTokens: 9000 }),
          snap(ago(1), { costUsd: 0.6, tokensIn: 6000, tokensOut: 3000, cacheReadTokens: 10 }),
        ],
      },
    ]
    const r = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(r.total.cacheReadTokens).toBe(0)
  })
})

describe("deriveSessionType re-export", () => {
  // The rollup's `type` dimension must use the SAME classifier as every other
  // surface — the canonical rules are pinned once, in
  // `src/__tests__/session-type.test.ts`. Same function object, not a copy.
  it("is the one shared classifier, not a local copy", () => {
    expect(deriveSessionType).toBe(sharedDeriveSessionType)
  })

  it("still classifies the anchors the byType tests rely on", () => {
    expect(deriveSessionType({ origin: "ci:pr-review" })).toBe("ci")
    expect(deriveSessionType({ origin: "sandbox:e2b" })).toBe("sandbox")
    expect(deriveSessionType({ origin: "codex" })).toBe("local")
  })
})

describe("rollupUsage byDay", () => {
  // NOW = 2026-07-24T12:00Z. ago(30) = 07-23 06:00Z, ago(20) = 07-23 16:00Z,
  // ago(5) = 07-24 07:00Z, ago(60) = 07-21 23:00Z (before a 2d window).
  const session = (snapshots: UsageSnapshotRecord[]): SessionSnapshots => ({ sessionId: "s", snapshots })

  it("is absent unless requested", () => {
    const r = rollupUsage([session([snap(ago(5), { costUsd: 1 })])], { window: "2d", nowMs: NOW })
    expect(r.byDay).toBeUndefined()
  })

  it("splits cumulative snapshots per UTC day against the previous day's last snapshot", () => {
    const r = rollupUsage(
      [
        session([
          snap(ago(60), { costUsd: 1, tokensIn: 10, tokensOut: 1 }),
          snap(ago(30), { costUsd: 3, tokensIn: 30, tokensOut: 3 }),
          snap(ago(20), { costUsd: 4, tokensIn: 40, tokensOut: 4 }),
          snap(ago(5), { costUsd: 10, tokensIn: 100, tokensOut: 10 }),
        ]),
      ],
      { window: "2d", nowMs: NOW, byDay: true },
    )
    expect(r.byDay?.map(d => [d.day, d.spentUsd, d.tokensIn])).toEqual([
      ["2026-07-23", 3, 30],
      ["2026-07-24", 6, 60],
    ])
    const sum = r.byDay!.reduce((a, d) => a + d.spentUsd, 0)
    expect(sum).toBeCloseTo(r.total.spentUsd)
  })

  it("omits days without snapshots instead of inventing zero rows", () => {
    const r = rollupUsage(
      [session([snap(ago(70), { costUsd: 1 }), snap(ago(5), { costUsd: 2 })])],
      { window: "4d", nowMs: NOW, byDay: true },
    )
    expect(r.byDay?.map(d => d.day)).toEqual(["2026-07-21", "2026-07-24"])
  })

  it("merges sessions on the same day and keeps unpriced tokens separate", () => {
    const r = rollupUsage(
      [
        session([snap(ago(5), { costUsd: 2, tokensIn: 5, tokensOut: 5 })]),
        { sessionId: "u", snapshots: [snap(ago(4), { source: "no-pricing", tokensIn: 7, tokensOut: 3 })] },
      ],
      { window: "1d", nowMs: NOW, byDay: true },
    )
    expect(r.byDay).toHaveLength(1)
    expect(r.byDay?.[0]).toMatchObject({ day: "2026-07-24", spentUsd: 2, unpricedTokens: 10 })
  })

  it("assigns a snapshot just before midnight UTC to the earlier day", () => {
    const r = rollupUsage(
      [session([snap("2026-07-23T23:59:59.000Z", { costUsd: 1 }), snap("2026-07-24T00:00:00.000Z", { costUsd: 3 })])],
      { window: "2d", nowMs: NOW, byDay: true },
    )
    expect(r.byDay?.map(d => [d.day, d.spentUsd])).toEqual([
      ["2026-07-23", 1],
      ["2026-07-24", 2],
    ])
  })
})

describe("rollupUsage speed", () => {
  it("sums tokens and wall time per bucket before dividing, never averaging rates", () => {
    // Two sessions on the same model: 100 tok/s and 20 tok/s. Summed, they are
    // 220 tokens over 3 s = 73.3 tok/s — an average of the two rates (60) would
    // be wrong, because the fast session did most of the work.
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "ses_fast",
        profileRef: "team",
        harness: "harness-a",
        snapshots: [
          snap(ago(1), {
            costUsd: 1,
            tokensOut: 200,
            outputIncludesReasoning: true,
            reasoningTokens: 100,
            genWallTokens: 200,
            genWallMs: 2_000,
            textWallTokens: 100,
            textWallMs: 1_000,
            reasoningWallTokens: 100,
            reasoningWallMs: 1_000,
          }),
        ],
      },
      {
        sessionId: "ses_slow",
        profileRef: "team",
        harness: "harness-b",
        snapshots: [
          snap(ago(1), {
            costUsd: 1,
            tokensOut: 20,
            outputIncludesReasoning: true,
            reasoningTokens: 0,
            genWallTokens: 20,
            genWallMs: 1_000,
            textWallTokens: 20,
            textWallMs: 1_000,
          }),
        ],
      },
    ]

    const out = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(out.total.speed).toMatchObject({
      outputTokensPerSec: 73.3,
      textTokensPerSec: 60,
      reasoningTokensPerSec: 100,
    })
    expect(out.total.speed?.genWallMs).toBe(3_000)
    // Visible output across both sessions: (200 − 100) + 20 = 120 tokens, so
    // the text wall covers 120 of them.
    expect(out.total.speed?.textCoverage).toBe(1)
    expect(out.total.speed?.reasoningCoverage).toBe(1)

    const byModel = out.byModel[0]!
    expect(byModel.speed?.outputTokensPerSec).toBe(73.3)
    // A per-harness bucket holds one session each, so its rate is that
    // session's own.
    expect(out.byHarness.find(h => h.harness === "harness-a")?.speed?.outputTokensPerSec).toBe(100)
    expect(out.byHarness.find(h => h.harness === "harness-b")?.speed?.outputTokensPerSec).toBe(20)
  })

  it("only counts what happened inside the window, against the pre-window baseline", () => {
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "ses_base",
        snapshots: [
          // Before the window: 1 000 tokens of prior work.
          snap(ago(10), { costUsd: 1, tokensOut: 1_000, genWallTokens: 1_000, genWallMs: 10_000 }),
          // Inside it: 500 more tokens over 5 s.
          snap(ago(1), { costUsd: 2, tokensOut: 1_500, genWallTokens: 1_500, genWallMs: 15_000 }),
        ],
      },
    ]
    const out = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(out.total.speed?.outputTokensPerSec).toBe(100)
    expect(out.total.speed?.genWallMs).toBe(5_000)
  })

  it("omits speed for a bucket whose sessions were never timed", () => {
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "ses_untimed",
        snapshots: [snap(ago(1), { costUsd: 0.5, tokensOut: 800 })],
      },
    ]
    const out = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(out.total).not.toHaveProperty("speed")
    expect(out.byModel[0]).not.toHaveProperty("speed")
    expect(out.total.tokensOut).toBe(800)
  })

  it("keeps the per-day buckets summing to the window's throughput", () => {
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "ses_two_days",
        snapshots: [
          snap("2026-07-23T10:00:00.000Z", {
            costUsd: 1,
            tokensOut: 100,
            genWallTokens: 100,
            genWallMs: 1_000,
          }),
          snap("2026-07-24T10:00:00.000Z", {
            costUsd: 2,
            tokensOut: 300,
            genWallTokens: 300,
            genWallMs: 2_000,
          }),
        ],
      },
    ]
    const out = rollupUsage(sessions, { window: "7d", nowMs: NOW, byDay: true })
    const days = out.byDay ?? []
    expect(days.map(d => d.day)).toEqual(["2026-07-23", "2026-07-24"])
    expect(days[0]?.speed?.genWallMs).toBe(1_000)
    expect(days[1]?.speed?.genWallMs).toBe(1_000)
    expect((days[0]?.speed?.genWallMs ?? 0) + (days[1]?.speed?.genWallMs ?? 0)).toBe(
      out.total.speed?.genWallMs,
    )
  })
})

describe("rollupUsage speed, mixed inclusion conventions", () => {
  it("sums each session's own visible-output count, so a bucket of disagreeing harnesses still divides right", () => {
    // Session A folds reasoning into its output (200 out, 100 of them
    // reasoning → 100 visible) and emits 100 text tokens inside text walls.
    // Session B keeps reasoning in its own bucket (30 out, 40 reasoning → 30
    // visible) and emits 25 text tokens. The bucket's denominator is 130, not
    // 230 (the raw output total) and not 200 (A's convention applied to both).
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "ses_folded",
        profileRef: "team",
        harness: "harness-folds",
        snapshots: [
          snap(ago(1), {
            costUsd: 1,
            tokensOut: 200,
            outputIncludesReasoning: true,
            reasoningTokens: 100,
            // The writer records the visible count too: the canonical figure
            // must win over re-deriving it from the counters.
            textTokens: 100,
            genWallTokens: 200,
            genWallMs: 2_000,
            textWallTokens: 100,
            textWallMs: 1_000,
          }),
        ],
      },
      {
        sessionId: "ses_separate",
        profileRef: "team",
        harness: "harness-separate",
        type: "local",
        snapshots: [
          snap(ago(1), {
            costUsd: 1,
            tokensOut: 30,
            outputIncludesReasoning: false,
            reasoningTokens: 40,
            textTokens: 30,
            genWallTokens: 30,
            genWallMs: 1_000,
            textWallTokens: 25,
            textWallMs: 500,
          }),
        ],
      },
    ]

    const out = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    // 125 text-wall tokens over 130 visible output tokens.
    expect(out.total.speed?.textCoverage).toBe(0.962)
    expect(out.total.speed?.textTokensPerSec).toBe(83.3)
    expect(out.byProfile[0]?.speed?.textCoverage).toBe(0.962)
    expect(out.byType[0]?.speed?.textCoverage).toBe(0.962)
    // 230 output tokens over 3 s of generation.
    expect(out.total.speed?.outputTokensPerSec).toBe(76.7)
  })

  it("prefers the recorded visible count over re-deriving it", () => {
    // The flag says reasoning is folded in, so re-deriving would give 80
    // visible tokens; the snapshot says 70, and that is what coverage uses.
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "ses_recorded",
        snapshots: [
          snap(ago(1), {
            costUsd: 1,
            tokensOut: 100,
            outputIncludesReasoning: true,
            reasoningTokens: 20,
            textTokens: 70,
            genWallTokens: 100,
            genWallMs: 1_000,
            textWallTokens: 63,
            textWallMs: 500,
          }),
        ],
      },
    ]
    const out = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(out.total.speed?.textCoverage).toBe(0.9)
  })
})

describe("rollupUsage speed, coverage denominator at the upgrade boundary", () => {
  it("subtracts a baseline written before textTokens existed instead of counting the session's lifetime", () => {
    // The baseline predates `textTokens` (a snapshot written before the field
    // shipped): its visible count is 400 − 100 = 300, derived from its own
    // counters. The latest snapshot records 450. The window therefore covers
    // 150 visible tokens, not the 450 lifetime ones.
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "ses_boundary",
        snapshots: [
          snap(ago(10), {
            costUsd: 1,
            tokensOut: 400,
            outputIncludesReasoning: true,
            reasoningTokens: 100,
            genWallTokens: 400,
            genWallMs: 4_000,
            textWallTokens: 300,
            textWallMs: 3_000,
          }),
          snap(ago(1), {
            costUsd: 2,
            tokensOut: 600,
            outputIncludesReasoning: true,
            reasoningTokens: 150,
            textTokens: 450,
            genWallTokens: 600,
            genWallMs: 6_000,
            textWallTokens: 450,
            textWallMs: 4_500,
          }),
        ],
      },
    ]

    const out = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    // 150 text-wall tokens over 150 visible tokens. Reading the absent baseline
    // field as 0 would have given 150 / 450 = 0.333.
    expect(out.total.speed?.textCoverage).toBe(1)
    expect(out.total.speed?.textTokensPerSec).toBe(100)
    expect(out.total.speed?.outputTokensPerSec).toBe(100)
    expect(out.total.speed?.genWallMs).toBe(2_000)
  })

  it("leaves coverage unmeasured when the baseline cannot say how much of its output was visible", () => {
    // The baseline carries no `textTokens`, no inclusion flag and no reasoning
    // count, so nothing in it says how much of its output was visible. Reading
    // that as 0 would divide the window by the session's 600-token lifetime.
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "ses_unknown_baseline",
        snapshots: [
          snap(ago(10), { costUsd: 1, tokensOut: 400, genWallTokens: 400, genWallMs: 4_000 }),
          snap(ago(1), {
            costUsd: 2,
            tokensOut: 600,
            textTokens: 450,
            genWallTokens: 600,
            genWallMs: 6_000,
            textWallTokens: 450,
            textWallMs: 4_500,
          }),
        ],
      },
    ]

    const out = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    // The rates are still measured — only the coverage that needs the
    // denominator is refused.
    expect(out.total.speed?.textTokensPerSec).toBe(100)
    expect(out.total.speed?.outputTokensPerSec).toBe(100)
    expect(out.total.speed?.textCoverage).toBeUndefined()
  })

  it("rejects a split that claims more reasoning than output, like the writer does", () => {
    // reasoningTokens > tokensOut is not a split the writer would record (see
    // projectOutputComposition), so it is not a baseline this window may
    // subtract either — clamping it to 0 would silently restore the bug.
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "ses_invalid_split",
        snapshots: [
          snap(ago(10), {
            costUsd: 1,
            tokensOut: 100,
            reasoningTokens: 400,
            outputIncludesReasoning: true,
            genWallTokens: 100,
            genWallMs: 1_000,
          }),
          snap(ago(1), {
            costUsd: 2,
            tokensOut: 600,
            textTokens: 450,
            genWallTokens: 600,
            genWallMs: 6_000,
            textWallTokens: 450,
            textWallMs: 4_500,
          }),
        ],
      },
    ]

    const out = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    expect(out.total.speed?.textTokensPerSec).toBe(100)
    expect(out.total.speed?.textCoverage).toBeUndefined()
  })

  it("refuses a declared split whose record carries no output count", () => {
    // `outputIncludesReasoning: false` says the whole output is visible, but
    // only says HOW MUCH when `tokensOut` is there. The writer records no
    // `textTokens` for such a record (see projectOutputComposition), so reading
    // it as 0 here would divide the window by the session's lifetime count —
    // the exact denominator bug this baseline exists to avoid.
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "ses_split_without_output",
        snapshots: [
          snap(ago(10), {
            costUsd: 1,
            outputIncludesReasoning: false,
            genWallTokens: 400,
            genWallMs: 4_000,
          }),
          snap(ago(1), {
            costUsd: 2,
            tokensOut: 600,
            textTokens: 450,
            genWallTokens: 600,
            genWallMs: 6_000,
            textWallTokens: 450,
            textWallMs: 4_500,
          }),
        ],
      },
    ]

    const out = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    // Rates with their own deltas stay measured; only coverage is refused.
    expect(out.total.speed?.textTokensPerSec).toBe(100)
    expect(out.total.speed?.outputTokensPerSec).toBe(100)
    expect(out.total.speed?.textCoverage).toBeUndefined()
  })

  it("refuses a reasoning split without an output count, both with and without reasoning", () => {
    // The other derived branch. Without `tokensOut` the writer records no
    // `textTokens`, so there is nothing to subtract from — and the two cases
    // are not alike: a non-zero reasoning count exceeded the missing output
    // (already refused before), while a reasoning count of 0 compared equal and
    // handed back 0 - 0 = 0, a measured-looking zero. Both must be unmeasured.
    const withoutOutput = (reasoningTokens: number): SessionSnapshots => ({
      sessionId: `ses_reasoning_${reasoningTokens}`,
      snapshots: [
        snap(ago(10), {
          costUsd: 1,
          outputIncludesReasoning: true,
          reasoningTokens,
          genWallTokens: 400,
          genWallMs: 4_000,
        }),
        snap(ago(1), {
          costUsd: 2,
          tokensOut: 600,
          textTokens: 450,
          genWallTokens: 600,
          genWallMs: 6_000,
          textWallTokens: 450,
          textWallMs: 4_500,
        }),
      ],
    })

    for (const sessions of [[withoutOutput(7)], [withoutOutput(0)]]) {
      const out = rollupUsage(sessions, { window: "5h", nowMs: NOW })
      expect(out.total.speed?.textTokensPerSec).toBe(100)
      expect(out.total.speed?.outputTokensPerSec).toBe(100)
      expect(out.total.speed?.textCoverage).toBeUndefined()
    }
  })

  it("keeps a bucket's coverage unmeasured when one member cannot say and another can", () => {
    // Summing only the members that can say would shrink the denominator and
    // overstate the coverage of the whole bucket, so unknown wins.
    const sessions: SessionSnapshots[] = [
      {
        sessionId: "ses_cannot_say",
        snapshots: [
          snap(ago(10), { costUsd: 1, tokensOut: 400, genWallTokens: 400, genWallMs: 4_000 }),
          snap(ago(1), {
            costUsd: 2,
            tokensOut: 600,
            textTokens: 450,
            genWallTokens: 600,
            genWallMs: 6_000,
            textWallTokens: 450,
            textWallMs: 4_500,
          }),
        ],
      },
      {
        sessionId: "ses_can_say",
        snapshots: [
          snap(ago(10), {
            costUsd: 1,
            tokensOut: 100,
            textTokens: 80,
            genWallTokens: 100,
            genWallMs: 1_000,
            textWallTokens: 80,
            textWallMs: 800,
          }),
          snap(ago(1), {
            costUsd: 2,
            tokensOut: 200,
            textTokens: 160,
            genWallTokens: 200,
            genWallMs: 2_000,
            textWallTokens: 160,
            textWallMs: 1_600,
          }),
        ],
      },
    ]

    const out = rollupUsage(sessions, { window: "5h", nowMs: NOW })
    // 450 + 80 text-wall tokens over 800 ms + 1 600 ms of text wall: both
    // rates stand, only the denominator they would divide by is refused.
    expect(out.total.speed?.textTokensPerSec).toBe(100)
    expect(out.total.speed?.textCoverage).toBeUndefined()
  })
})
