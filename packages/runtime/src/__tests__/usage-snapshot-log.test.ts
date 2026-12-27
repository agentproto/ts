/**
 * The durable `usage_snapshot` reader (`usage-snapshot-log.ts`) — the
 * on-disk half of the cache split.
 *
 * The WRITER (`transcript-writer.ts`'s `recordUsageSnapshot`) already records
 * `cacheReadTokens` / `cacheWriteTokens` / `reasoningTokens` on every
 * snapshot that carries them (claude-code's transcript reader, hermes'
 * state.db, opencode.db). This reader used to drop them on the floor, so
 * every consumer of the durable path (the `usage_rollup` tool / service)
 * saw a cache-less session. These tests pin the projection: the split comes
 * back, and a snapshot that never had one keeps the field ABSENT — never a
 * measured 0.
 */

import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { readUsageSnapshots } from "../accounts/usage-snapshot-log.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"

const dirs: string[] = []

afterEach(async () => {
  const { rm } = await import("node:fs/promises")
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

/** Write an events.jsonl for `sessionId` with the given `usage_snapshot`
 *  records (plus whatever else the caller wants in the file). */
async function writeEvents(
  sessionId: string,
  baseDir: string,
  records: Array<Record<string, unknown>>,
): Promise<void> {
  const dir = join(baseDir, sessionId)
  await mkdir(dir, { recursive: true })
  const lines = records.map((r, i) => JSON.stringify({ seq: i, ts: "2026-07-24T12:00:00.000Z", ...r }))
  await writeFile(sessionEventsPath(sessionId, baseDir), `${lines.join("\n")}\n`, "utf8")
}

async function tmpDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "usage-snapshot-log-test-"))
  dirs.push(dir)
  return dir
}

describe("readUsageSnapshots", () => {
  it("projects the cache split off the durable record", async () => {
    const baseDir = await tmpDir()
    await writeEvents("sess_a", baseDir, [
      {
        kind: "usage_snapshot",
        sessionId: "sess_a",
        model: "claude-sonnet-4-5",
        costUsd: 0.42,
        tokensIn: 1_000,
        tokensOut: 500,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 3_000,
        reasoningTokens: 128,
        outputIncludesReasoning: false,
        textTokens: 500,
        genWallTokens: 200,
        genWallMs: 125,
        source: "adapter",
      },
    ])

    const records = await readUsageSnapshots("sess_a", baseDir)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      model: "claude-sonnet-4-5",
      costUsd: 0.42,
      tokensIn: 1_000,
      tokensOut: 500,
      cacheReadTokens: 20_000,
      cacheWriteTokens: 3_000,
      reasoningTokens: 128,
      outputIncludesReasoning: false,
      textTokens: 500,
      genWallTokens: 200,
      genWallMs: 125,
      source: "adapter",
    })
  })

  it("a snapshot without the split keeps the fields ABSENT, never 0", async () => {
    const baseDir = await tmpDir()
    await writeEvents("sess_b", baseDir, [
      {
        kind: "usage_snapshot",
        sessionId: "sess_b",
        costUsd: 0.01,
        tokensIn: 10,
        tokensOut: 5,
        source: "computed",
      },
    ])

    const records = await readUsageSnapshots("sess_b", baseDir)
    expect(records).toHaveLength(1)
    const rec = records[0]!
    expect(rec.cacheReadTokens).toBeUndefined()
    expect(rec.cacheWriteTokens).toBeUndefined()
    expect(rec.reasoningTokens).toBeUndefined()
    expect(rec.genWallMs).toBeUndefined()
    expect(rec.turns).toBeUndefined()
    expect(rec.toolCalls).toBeUndefined()
    expect(rec.durationMs).toBeUndefined()
    expect(rec.contextSize).toBeUndefined()
    expect(rec.contextUsed).toBeUndefined()
    expect("cacheReadTokens" in rec).toBe(false)
    expect("reasoningTokens" in rec).toBe(false)
    expect("turns" in rec).toBe(false)
    expect("contextUsed" in rec).toBe(false)
  })

  it("projects the cumulative activity and context counters off the durable record", async () => {
    const baseDir = await tmpDir()
    await writeEvents("sess_activity", baseDir, [
      {
        kind: "usage_snapshot",
        sessionId: "sess_activity",
        costUsd: 0.42,
        turns: 3,
        toolCalls: 11,
        durationMs: 12_345,
        contextSize: 200_000,
        contextUsed: 54_321,
        source: "computed",
      },
    ])

    const records = await readUsageSnapshots("sess_activity", baseDir)
    expect(records).toEqual([
      {
        ts: "2026-07-24T12:00:00.000Z",
        costUsd: 0.42,
        turns: 3,
        toolCalls: 11,
        durationMs: 12_345,
        contextSize: 200_000,
        contextUsed: 54_321,
        source: "computed",
      },
    ])
  })

  it("skips non-snapshot records and malformed lines, and never throws on a missing file", async () => {
    const baseDir = await tmpDir()
    await writeEvents("sess_c", baseDir, [
      { kind: "turn-end", reason: "done" },
      { kind: "usage_snapshot", sessionId: "sess_c", costUsd: 0.02, source: "adapter" },
    ])
    // A malformed line appended after the good ones.
    const path = sessionEventsPath("sess_c", baseDir)
    const { appendFile } = await import("node:fs/promises")
    await appendFile(path, "{not json\n", "utf8")

    const records = await readUsageSnapshots("sess_c", baseDir)
    expect(records).toHaveLength(1)
    expect(records[0]?.costUsd).toBe(0.02)

    // Missing file → empty, no throw.
    await expect(readUsageSnapshots("sess_missing", baseDir)).resolves.toEqual([])
  })

  // E99: a transcript is mostly tool output. Parsing every line of every
  // transcript made one rollup allocate the whole corpus; only a line that
  // can be a usage_snapshot is parsed.
  it("parses only the lines that mention usage_snapshot", async () => {
    const baseDir = await tmpDir()
    const filler = Array.from({ length: 200 }, (_, i) => ({ kind: "event", event: { type: "tool_result", output: `x${i}` } }))
    await writeEvents("sess_mixed", baseDir, [
      ...filler,
      { kind: "usage_snapshot", source: "adapter", costUsd: 0.5 },
      ...filler,
    ])
    const parse = vi.spyOn(JSON, "parse")
    try {
      const out = await readUsageSnapshots("sess_mixed", baseDir)
      expect(out).toEqual([{ ts: "2026-07-24T12:00:00.000Z", source: "adapter", costUsd: 0.5 }])
      expect(parse.mock.calls.length).toBeLessThanOrEqual(1)
    } finally {
      parse.mockRestore()
    }
  })

  it("reads a line split across stream chunks and a file without a trailing newline", async () => {
    const baseDir = await tmpDir()
    const dir = join(baseDir, "sess_big")
    await mkdir(dir, { recursive: true })
    const big = JSON.stringify({ seq: 1, ts: "2026-07-24T12:00:00.000Z", kind: "event", output: "y".repeat(200_000) })
    const snapLine = JSON.stringify({ seq: 2, ts: "2026-07-24T12:00:01.000Z", kind: "usage_snapshot", source: "computed", tokensIn: 3 })
    await writeFile(sessionEventsPath("sess_big", baseDir), `${big}\n${snapLine}`, "utf8")
    await expect(readUsageSnapshots("sess_big", baseDir)).resolves.toEqual([
      { ts: "2026-07-24T12:00:01.000Z", source: "computed", tokensIn: 3 },
    ])
  })
})
