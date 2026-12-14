/**
 * Antigravity token accounting — end to end through the sessions registry.
 *
 * The ACP arm now publishes the prompt response's cumulative token usage
 * (input/output, cache read/write, thinking) as a `usage_update`. This pins
 * that the daemon MIRRORS those fields onto the descriptor, prices them from
 * the in-repo catalog in the durable `usage_snapshot`, and that the rollup
 * sums the priced snapshot (source `computed`, no longer `none`).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import { rollupUsage, type UsageSnapshotRecord } from "../accounts/usage-rollup.js"

const MODEL = "gemini-4-neon"

/** An Antigravity-shaped session: its ACP arm emits one cumulative
 *  usage_update carrying real tokens (plus cache/thinking), then turn-end. */
function antigravitySession(): AgentSessionLike {
  return {
    sessionId: "antigravity-adapter-sess",
    async *send() {
      yield {
        kind: "usage_update",
        size: 0,
        used: 0,
        tokensIn: 1_000_000,
        tokensOut: 100_000,
        cacheReadTokens: 200_000,
        cacheWriteTokens: 50_000,
        reasoningTokens: 10_000,
      }
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
  }
}

async function readSnapshots(path: string): Promise<Array<Record<string, unknown>>> {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (existsSync(path)) {
      const records = readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(r => r.kind === "usage_snapshot")
      if (records.length > 0) return records
    }
    await new Promise(r => setTimeout(r, 25))
  }
  return []
}

describe("Antigravity token usage → descriptor → durable snapshot → rollup", () => {
  let tmp: string
  let transcriptDir: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "antigravity-usage-test-"))
    transcriptDir = join(tmp, "sessions")
  })

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true })
  })

  it("mirrors cache/thinking tokens onto the descriptor", async () => {
    const registry = createSessionsRegistry({ persist: false, transcriptDir })
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: antigravitySession(),
      adapterSlug: "antigravity",
      model: MODEL,
    })
    await registry.sendPrompt(desc.id, "hi")

    const live = registry.get(desc.id)
    expect(live?.tokensIn).toBe(1_000_000)
    expect(live?.tokensOut).toBe(100_000)
    expect(live?.cacheReadTokens).toBe(200_000)
    expect(live?.cacheWriteTokens).toBe(50_000)
    expect(live?.reasoningTokens).toBe(10_000)

    // Let the turn-end snapshot write create the transcript dir before the
    // exit recap writes into it.
    await new Promise(r => setTimeout(r, 50))
    registry.shutdown()
  })

  it("records a computed usage_snapshot with a real cost (no longer source none)", async () => {
    const registry = createSessionsRegistry({ persist: false, transcriptDir })
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: antigravitySession(),
      adapterSlug: "antigravity",
      model: MODEL,
    })
    await registry.sendPrompt(desc.id, "hi")

    const snapshots = await readSnapshots(sessionEventsPath(desc.id, transcriptDir))
    const snap = snapshots[snapshots.length - 1]!
    expect(snap.source).toBe("computed")
    expect(snap.model).toBe(MODEL)
    expect(snap.tokensIn).toBe(1_000_000)
    expect(snap.tokensOut).toBe(100_000)
    expect(snap.cacheReadTokens).toBe(200_000)
    expect(snap.cacheWriteTokens).toBe(50_000)
    expect(snap.reasoningTokens).toBe(10_000)
    // gemini-4-neon: $3/1M in, $15/1M out, cacheRead ×0.05, cacheWrite ×1.
    // 3 + 1.5 + (200k × 0.15/1M) + (50k × 3/1M) = 4.68
    expect(snap.costUsd).toBeCloseTo(4.68, 10)

    registry.shutdown()
  })

  it("the priced snapshot rolls up to real spend for the session", async () => {
    const registry = createSessionsRegistry({ persist: false, transcriptDir })
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: antigravitySession(),
      adapterSlug: "antigravity",
      model: MODEL,
    })
    await registry.sendPrompt(desc.id, "hi")

    const snapshots = await readSnapshots(sessionEventsPath(desc.id, transcriptDir))
    const last = snapshots[snapshots.length - 1]!
    const record: UsageSnapshotRecord = {
      ts: String(last.ts ?? new Date().toISOString()),
      source: "computed",
      ...(typeof last.costUsd === "number" ? { costUsd: last.costUsd } : {}),
      ...(typeof last.tokensIn === "number" ? { tokensIn: last.tokensIn } : {}),
      ...(typeof last.tokensOut === "number" ? { tokensOut: last.tokensOut } : {}),
      ...(typeof last.cacheReadTokens === "number" ? { cacheReadTokens: last.cacheReadTokens } : {}),
      ...(typeof last.cacheWriteTokens === "number" ? { cacheWriteTokens: last.cacheWriteTokens } : {}),
      ...(typeof last.reasoningTokens === "number" ? { reasoningTokens: last.reasoningTokens } : {}),
      ...(typeof last.model === "string" ? { model: last.model } : {}),
    }

    const rollup = rollupUsage(
      [{ sessionId: desc.id, harness: "antigravity", snapshots: [record] }],
      { window: "5h", nowMs: Date.parse(record.ts) + 1000 },
    )
    expect(rollup.total.spentUsd).toBeCloseTo(4.68, 10)
    expect(rollup.total.tokensIn).toBe(1_000_000)
    expect(rollup.total.tokensOut).toBe(100_000)
    expect(rollup.total.cacheReadTokens).toBe(200_000)

    registry.shutdown()
  })
})
