/**
 * The incremental `usage_snapshot` cache keeps one entry per transcript ever
 * read, for the daemon's lifetime, each with three small buffers (`head`,
 * `tail`, `pending`). Built with `Buffer.from` / `Buffer.concat`, those were
 * slices of Node's shared 64 KiB pool slabs, and a slice keeps its whole slab
 * alive: on the local daemon (2026-12-21) 49 112 entries pinned 1 910 slabs,
 * 125 MB, for a few MB of real bytes. The cache must own exactly its bytes.
 */
import { afterEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  readUsageSnapshots,
  resetUsageSnapshotCache,
  usageSnapshotCacheStats,
} from "../accounts/usage-snapshot-log.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"

const dirs: string[] = []

afterEach(() => {
  resetUsageSnapshotCache()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function snapLine(ts: string, costUsd: number): string {
  return JSON.stringify({ seq: 1, ts, kind: "usage_snapshot", sessionId: "s", costUsd, tokensIn: 10, tokensOut: 5, source: "computed" }) + "\n"
}

describe("usage snapshot cache memory", () => {
  it("keeps buffers that own their bytes, not slices of pool slabs", async () => {
    resetUsageSnapshotCache()
    const base = mkdtempSync(join(tmpdir(), "usage-snapshot-memory-"))
    dirs.push(base)
    const sessions = 200
    // A trailing fragment without a newline, so every entry also keeps `pending`.
    const partial = '{"kind":"tool_call","partial":'
    for (let i = 0; i < sessions; i++) {
      const id = `sess_${String(i).padStart(4, "0")}`
      mkdirSync(join(base, id), { recursive: true })
      writeFileSync(
        sessionEventsPath(id, base),
        '{"kind":"session-start"}\n' + snapLine(`2026-12-21T10:${String(i % 60).padStart(2, "0")}:00.000Z`, i) + partial,
      )
    }
    for (let i = 0; i < sessions; i++) {
      const records = await readUsageSnapshots(`sess_${String(i).padStart(4, "0")}`, base)
      expect(records).toHaveLength(1)
      // Other code allocates from the same pool between reads, as the daemon does.
      Buffer.from("x".repeat(512))
    }
    const stats = usageSnapshotCacheStats()
    expect(stats.entries).toBe(sessions)
    expect(stats.records).toBe(sessions)
    // head + tail (64 bytes each) + the partial line: what the cache needs.
    const needed = sessions * (64 + 64 + Buffer.byteLength(partial))
    expect(stats.bufferBytes).toBeLessThanOrEqual(needed)
  })
})
