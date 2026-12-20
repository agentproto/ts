/**
 * `readUsageSnapshots` on a read that fails mid-stream: the records parsed
 * before the error come back, the read never throws (E99 review).
 */
import { describe, expect, it, vi } from "vitest"

const snapshot = (ts: string) => JSON.stringify({ kind: "usage_snapshot", ts, source: "adapter", costUsd: 0.1 })

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    open: vi.fn(async () => {
      const bytes = Buffer.from(
        `${snapshot("2026-11-02T01:00:00.000Z")}\n${snapshot("2026-11-02T02:00:00.000Z")}\n`,
        "utf8",
      )
      let reads = 0
      return {
        async stat() {
          // The file has more bytes than the read returns before failing.
          return { dev: 1, ino: 1, size: bytes.length + 1024, mtimeMs: 1 }
        },
        async read(buffer: Buffer, offset: number, length: number) {
          reads++
          if (reads > 1) {
            throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" })
          }
          const n = Math.min(length, bytes.length)
          bytes.copy(buffer, offset, 0, n)
          return { bytesRead: n, buffer }
        },
        async close() {},
      }
    }),
  }
})

describe("readUsageSnapshots on a mid-stream read error", () => {
  it("returns the records parsed before the error", async () => {
    const { readUsageSnapshots } = await import("../usage-snapshot-log.js")
    const records = await readUsageSnapshots("sess_eio", "/nonexistent-base")
    expect(records.map(r => r.ts)).toEqual(["2026-11-02T01:00:00.000Z", "2026-11-02T02:00:00.000Z"])
  })
})
