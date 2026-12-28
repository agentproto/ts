/**
 * Focused coverage for `collectSessionSnapshots` — the impure disk-read +
 * descriptor-join shared by the `usage_rollup` MCP tool and `GET /usage/rollup`.
 *
 * The pure windowing/pricing math is owned by usage-rollup.test.ts; here we
 * only assert the collection contract: which sessions are included, how the
 * onlyIds/profileRef filters bite, and that the attribution keys are resolved
 * off the descriptor.
 */
import { describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SessionsRegistry } from "../sessions/sessions.js"
import type { UsageRollup, UsageSnapshotRecord } from "../accounts/usage-rollup.js"
import {
  collectSessionSnapshots,
  enrichWithRemainingQuota,
  resetTranscriptSweepCache,
} from "../accounts/usage-rollup-service.js"
import type {
  QuotaReadableProfile,
  RemainingQuota,
  RemainingQuotaReader,
} from "../accounts/remaining-quota.js"

/** One cumulative snapshot — the fields the collector forwards verbatim. */
function snap(costUsd: number): UsageSnapshotRecord {
  return { ts: "2026-07-24T00:00:00.000Z", costUsd, tokensIn: 10, tokensOut: 5, source: "computed" }
}

type DescStub = {
  id: string
  kind: string
  accessProfile?: { profileRef: string }
  harness?: string
  adapterSlug?: string
  origin?: string
  sandboxId?: string
  sandboxDeliveryTarget?: unknown
}

/** A path holding no session sidecars. `collectSessionSnapshots` unions the
 *  registry with the on-disk store, so a stub WITHOUT `transcriptBaseDir` would
 *  fall back to the default one and scan the host's real sessions — extra rows
 *  on a developer machine, and exact-array assertions failing there while
 *  passing in a clean CI container. */
const EMPTY_SESSIONS_DIR = join(tmpdir(), "agentproto-usage-rollup-no-sessions")

/** Minimal registry exposing only the members `collectSessionSnapshots`
 *  touches, plus an empty transcript dir so the disk half of that union finds
 *  nothing. Cast through unknown so we don't have to satisfy the whole (large)
 *  SessionsRegistry surface. */
function fakeRegistry(
  descriptors: DescStub[],
  snapshots: Record<string, UsageSnapshotRecord[]>,
): SessionsRegistry {
  return {
    list: () => descriptors,
    readUsageSnapshots: async (id: string) => snapshots[id] ?? [],
    transcriptBaseDir: EMPTY_SESSIONS_DIR,
  } as unknown as SessionsRegistry
}

describe("collectSessionSnapshots", () => {
  it("includes only agent-cli sessions that have ≥1 snapshot", async () => {
    const registry = fakeRegistry(
      [
        { id: "a", kind: "agent-cli", adapterSlug: "claude-code" },
        { id: "b", kind: "agent-cli", adapterSlug: "hermes" }, // no snapshots
        { id: "t", kind: "terminal" }, // wrong kind
        { id: "c", kind: "command" }, // wrong kind
      ],
      { a: [snap(1)], b: [], c: [snap(9)] },
    )
    const out = await collectSessionSnapshots(registry)
    expect(out.map(s => s.sessionId)).toEqual(["a"])
  })

  it("onlyIds filters to the subtree", async () => {
    const registry = fakeRegistry(
      [
        { id: "a", kind: "agent-cli", adapterSlug: "claude-code" },
        { id: "b", kind: "agent-cli", adapterSlug: "claude-code" },
        { id: "c", kind: "agent-cli", adapterSlug: "claude-code" },
      ],
      { a: [snap(1)], b: [snap(2)], c: [snap(3)] },
    )
    const out = await collectSessionSnapshots(registry, { onlyIds: new Set(["a", "c"]) })
    expect(out.map(s => s.sessionId).sort()).toEqual(["a", "c"])
  })

  it("profileRef keeps only sessions whose resolved profileRef matches", async () => {
    const registry = fakeRegistry(
      [
        { id: "a", kind: "agent-cli", accessProfile: { profileRef: "max" }, adapterSlug: "claude-code" },
        { id: "b", kind: "agent-cli", accessProfile: { profileRef: "team" }, adapterSlug: "claude-code" },
        { id: "c", kind: "agent-cli", adapterSlug: "claude-code" }, // no profile
      ],
      { a: [snap(1)], b: [snap(2)], c: [snap(3)] },
    )
    const out = await collectSessionSnapshots(registry, { profileRef: "max" })
    expect(out.map(s => s.sessionId)).toEqual(["a"])
  })

  it("resolves profileRef + harness off the descriptor (harness falls back to adapterSlug)", async () => {
    const registry = fakeRegistry(
      [
        // harness present → wins over adapterSlug
        { id: "a", kind: "agent-cli", accessProfile: { profileRef: "max" }, harness: "claude-code", adapterSlug: "cc-legacy" },
        // no harness → falls back to adapterSlug
        { id: "b", kind: "agent-cli", adapterSlug: "hermes" },
      ],
      { a: [snap(1)], b: [snap(2)] },
    )
    const out = await collectSessionSnapshots(registry)
    const a = out.find(s => s.sessionId === "a")
    const b = out.find(s => s.sessionId === "b")
    expect(a).toMatchObject({ profileRef: "max", harness: "claude-code" })
    expect(b).toMatchObject({ profileRef: undefined, harness: "hermes" })
  })

  it("derives each entry's type off the descriptor — ci, sandbox, local", async () => {
    const registry = fakeRegistry(
      [
        { id: "ci", kind: "agent-cli", adapterSlug: "claude-code", origin: "ci:pr-review" },
        { id: "box", kind: "agent-cli", adapterSlug: "claude-code", sandboxId: "sbx_1" },
        { id: "plain", kind: "agent-cli", adapterSlug: "claude-code" },
      ],
      { ci: [snap(1)], box: [snap(2)], plain: [snap(3)] },
    )
    const out = await collectSessionSnapshots(registry)
    const typeOf = (id: string) => out.find(s => s.sessionId === id)?.type
    expect(typeOf("ci")).toBe("ci")
    expect(typeOf("box")).toBe("sandbox")
    expect(typeOf("plain")).toBe("local")
  })

  it("tolerates a per-session read failure — treats it as no snapshots", async () => {
    const registry = {
      list: () => [
        { id: "a", kind: "agent-cli", adapterSlug: "claude-code" },
        { id: "boom", kind: "agent-cli", adapterSlug: "claude-code" },
      ],
      readUsageSnapshots: async (id: string) => {
        if (id === "boom") throw new Error("corrupt transcript")
        return [snap(1)]
      },
      transcriptBaseDir: EMPTY_SESSIONS_DIR,
    } as unknown as SessionsRegistry
    const out = await collectSessionSnapshots(registry)
    expect(out.map(s => s.sessionId)).toEqual(["a"])
  })

  // E99: every read streams one whole transcript; an unbounded fan-out over a
  // daemon's thousands of sessions held them all in heap at once. The order is
  // the canonical one (session id), not the registry's: the reducer adds money
  // in the order it is handed, so the same store must sum in the same sequence
  // whether the journal served part of it or nothing at all.
  it("reads at most 8 transcripts at a time, in canonical session order", async () => {
    let inFlight = 0
    let maxInFlight = 0
    const ids = Array.from({ length: 50 }, (_, i) => `s${i}`)
    const registry = {
      list: () => ids.map(id => ({ id, kind: "agent-cli" })),
      readUsageSnapshots: async () => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise(resolve => setTimeout(resolve, 1))
        inFlight--
        return [snap(1)]
      },
      transcriptBaseDir: EMPTY_SESSIONS_DIR,
    } as unknown as SessionsRegistry
    const out = await collectSessionSnapshots(registry)
    expect(out.map(s => s.sessionId)).toEqual([...ids].sort())
    expect(maxInFlight).toBeLessThanOrEqual(8)
  })

  it("never opens the transcript of a session outside the requested profile", async () => {
    const read: string[] = []
    const registry = {
      list: () => [
        { id: "mine", kind: "agent-cli", accessProfile: { profileRef: "max" } },
        { id: "theirs", kind: "agent-cli", accessProfile: { profileRef: "other" } },
        { id: "none", kind: "agent-cli" },
      ],
      readUsageSnapshots: async (id: string) => {
        read.push(id)
        return [snap(1)]
      },
      transcriptBaseDir: EMPTY_SESSIONS_DIR,
    } as unknown as SessionsRegistry
    const out = await collectSessionSnapshots(registry, { profileRef: "max" })
    expect(out.map(s => s.sessionId)).toEqual(["mine"])
    expect(read).toEqual(["mine"])
  })
})

function emptyBucket() {
  return { spentUsd: 0, tokensIn: 0, tokensOut: 0, unpricedTokens: 0 }
}

/** Minimal rollup carrying just the `byProfile` entries the enrichment reads. */
function rollupWithProfiles(profileRefs: string[]): UsageRollup {
  return {
    window: "5h",
    windowMs: 18_000_000,
    basis: "local-estimate",
    now: "2026-07-24T00:00:00.000Z",
    windowStart: "2026-07-23T19:00:00.000Z",
    total: emptyBucket(),
    byProfile: profileRefs.map(profileRef => ({ profileRef, ...emptyBucket() })),
    byModel: [],
    byHarness: [],
    byType: [],
    sessionsConsidered: profileRefs.length,
  }
}

const quota: RemainingQuota = {
  window: "5h",
  remaining: 123,
  resetsAt: "2026-07-24T05:00:00.000Z",
  basis: "provider",
}

const resolveAnthropic = (profileRef: string): QuotaReadableProfile => ({
  profileRef,
  endpoint: "anthropic",
  method: "oauth-bearer",
  source: "claude-code-oauth",
})

describe("enrichWithRemainingQuota", () => {
  it("attaches remaining for a resolvable profile", async () => {
    const reader: RemainingQuotaReader = {
      readRemainingQuota: async () => quota,
    }
    const out = await enrichWithRemainingQuota(rollupWithProfiles(["max"]), {
      reader,
      resolveProfile: resolveAnthropic,
      window: "5h",
    })
    expect(out.byProfile[0]?.remaining).toEqual(quota)
  })

  it("skips the 'unknown' profileRef entirely", async () => {
    const seen: string[] = []
    const reader: RemainingQuotaReader = {
      readRemainingQuota: async profile => {
        seen.push(profile.profileRef)
        return quota
      },
    }
    const out = await enrichWithRemainingQuota(rollupWithProfiles(["unknown", "max"]), {
      reader,
      resolveProfile: resolveAnthropic,
      window: "5h",
    })
    expect(seen).toEqual(["max"])
    const unknown = out.byProfile.find(p => p.profileRef === "unknown")
    const max = out.byProfile.find(p => p.profileRef === "max")
    expect(unknown?.remaining).toBeUndefined()
    expect(max?.remaining).toEqual(quota)
  })

  it("leaves the rollup intact when the reader rejects", async () => {
    const reader: RemainingQuotaReader = {
      readRemainingQuota: async () => {
        throw new Error("boom")
      },
    }
    const input = rollupWithProfiles(["max"])
    const out = await enrichWithRemainingQuota(input, {
      reader,
      resolveProfile: resolveAnthropic,
      window: "5h",
    })
    expect(out.byProfile[0]?.remaining).toBeUndefined()
    expect(out.byProfile[0]?.profileRef).toBe("max")
  })

  it("skips a profile that cannot be resolved", async () => {
    const reader: RemainingQuotaReader = {
      readRemainingQuota: async () => quota,
    }
    const out = await enrichWithRemainingQuota(rollupWithProfiles(["max"]), {
      reader,
      resolveProfile: () => undefined,
      window: "5h",
    })
    expect(out.byProfile[0]?.remaining).toBeUndefined()
  })
})


describe("collectSessionSnapshots — sinceMs (windowed read)", () => {
  const NOW = Date.now()
  const HOUR = 3_600_000

  /** A transcript dir per id, events.jsonl last modified `ageMs` ago; a sidecar
   *  only for ids listed in `sidecars`. */
  function transcripts(files: Record<string, number>, sidecars: string[] = []): string {
    const base = mkdtempSync(join(tmpdir(), "usage-since-"))
    for (const [id, ageMs] of Object.entries(files)) {
      const dir = join(base, id)
      mkdirSync(dir, { recursive: true })
      const events = join(dir, "events.jsonl")
      writeFileSync(events, "")
      const when = new Date(NOW - ageMs)
      utimesSync(events, when, when)
      if (sidecars.includes(id)) {
        writeFileSync(
          join(dir, "index.json"),
          JSON.stringify({ id, kind: "agent-cli", status: "exited", alive: false, startedAt: new Date(NOW - ageMs).toISOString() }),
        )
      }
    }
    return base
  }

  function registryOver(base: string, live: string[], snapshots: Record<string, UsageSnapshotRecord[]>): SessionsRegistry {
    return {
      list: () => live.map(id => ({ id, kind: "agent-cli", adapterSlug: "claude-code" })),
      readUsageSnapshots: async (id: string) => snapshots[id] ?? [],
      transcriptBaseDir: base,
    } as unknown as SessionsRegistry
  }

  it("skips live sessions whose transcript predates the window and keeps the recent ones", async () => {
    const base = transcripts({ fresh: HOUR, stale: 10 * HOUR })
    try {
      const registry = registryOver(base, ["fresh", "stale"], { fresh: [snap(1)], stale: [snap(2)] })
      const out = await collectSessionSnapshots(registry, { sinceMs: NOW - 5 * HOUR })
      expect(out.map(s => s.sessionId)).toEqual(["fresh"])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("finds recent disk-only sessions without scanning the old ones, and honours .forgotten", async () => {
    const base = transcripts(
      { diskRecent: HOUR, diskOld: 10 * HOUR, forgotten: HOUR },
      ["diskRecent", "diskOld", "forgotten"],
    )
    writeFileSync(join(base, "forgotten", ".forgotten"), "")
    try {
      const registry = registryOver(base, [], { diskRecent: [snap(1)], diskOld: [snap(2)], forgotten: [snap(3)] })
      const out = await collectSessionSnapshots(registry, { sinceMs: NOW - 5 * HOUR })
      expect(out.map(s => s.sessionId)).toEqual(["diskRecent"])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("reuses one sweep for COLD_TTL_MS, and resetTranscriptSweepCache re-reads the store", async () => {
    const base = transcripts({ a: HOUR })
    try {
      const registry = registryOver(base, ["a"], { a: [snap(1)] })
      expect((await collectSessionSnapshots(registry, { sinceMs: NOW - 5 * HOUR })).map(s => s.sessionId)).toEqual([
        "a",
      ])
      // Age the transcript out of the window. A second call inside the TTL is
      // served by the swept mtimes, so it still sees the session...
      const when = new Date(NOW - 10 * HOUR)
      utimesSync(join(base, "a", "events.jsonl"), when, when)
      expect((await collectSessionSnapshots(registry, { sinceMs: NOW - 5 * HOUR })).map(s => s.sessionId)).toEqual([
        "a",
      ])
      // ...and a fresh sweep, which is what the next TTL window does, drops it.
      resetTranscriptSweepCache()
      expect(await collectSessionSnapshots(registry, { sinceMs: NOW - 5 * HOUR })).toEqual([])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("sees a session started after the sweep without waiting for the next one", async () => {
    const base = transcripts({ first: HOUR })
    try {
      const live = ["first"]
      const registry = {
        list: () => live.map(id => ({ id, kind: "agent-cli", adapterSlug: "claude-code" })),
        readUsageSnapshots: async (id: string) => ({ first: [snap(1)], second: [snap(2)] })[id] ?? [],
        transcriptBaseDir: base,
      } as unknown as SessionsRegistry
      const sinceMs = NOW - 5 * HOUR
      expect((await collectSessionSnapshots(registry, { sinceMs })).map(s => s.sessionId)).toEqual(["first"])

      // A session that did not exist when the store was swept: no directory in
      // the cached listing, so the collector `stat`s it directly instead of
      // reporting nothing until the sweep expires.
      mkdirSync(join(base, "second"), { recursive: true })
      const events = join(base, "second", "events.jsonl")
      writeFileSync(events, "")
      const when = new Date(NOW - HOUR)
      utimesSync(events, when, when)
      live.push("second")
      expect((await collectSessionSnapshots(registry, { sinceMs })).map(s => s.sessionId).sort()).toEqual([
        "first",
        "second",
      ])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it("without sinceMs the whole store is still read", async () => {
    const base = transcripts({ a: HOUR, b: 10 * HOUR })
    try {
      const registry = registryOver(base, ["a", "b"], { a: [snap(1)], b: [snap(2)] })
      const out = await collectSessionSnapshots(registry)
      expect(out.map(s => s.sessionId).sort()).toEqual(["a", "b"])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
