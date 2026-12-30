import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import * as reader from "../accounts/usage-journal-read.js"
import { USAGE_JOURNAL_SCHEMA } from "../accounts/usage-journal.js"

const starts = vi.hoisted(() => [] as number[])
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args)
      const stream = file.createReadStream.bind(file)
      file.createReadStream = options => {
        starts.push(options?.start ?? 0)
        return stream(options)
      }
      return file
    },
  }
})

let dir: string
let path: string
const line = (n: number) => JSON.stringify({
  schema: USAGE_JOURNAL_SCHEMA, eventId: String(n), sessionId: "session",
  ts: "2026-07-24T00:00:00Z", source: "computed", usage: { tokensIn: n },
}) + "\n"

beforeEach(async () => {
  starts.length = 0
  dir = await mkdtemp(join(tmpdir(), "journal-reader-"))
  path = join(dir, "records-2026-07-24.jsonl")
  await writeFile(path, line(1))
})

afterEach(async () => {
  vi.useRealTimers()
  reader.resetUsageJournalReadCache()
  await rm(dir, { recursive: true, force: true })
})

it("reads only appended records and matches a full read", async () => {
  await reader.readUsageJournalSessions(dir)
  await appendFile(path, line(2))
  const incremental = await reader.readUsageJournalSessions(dir)
  expect(starts).toEqual([0, Buffer.byteLength(line(1))])
  reader.resetUsageJournalReadCache()
  expect(await reader.readUsageJournalSessions(dir)).toEqual(incremental)
  expect(incremental.sessions.get("session")?.snapshots.map(s => s.tokensIn)).toEqual([1, 2])
})

it("releases parsed records after an idle minute", async () => {
  vi.useFakeTimers()
  await reader.readUsageJournalSessions(dir)
  expect(reader.usageJournalReadCacheStats().records).toBe(1)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(reader.usageJournalReadCacheStats().records).toBe(0)
})

it("reads from zero after truncation or growth of an unterminated line", async () => {
  await reader.readUsageJournalSessions(dir)
  const next = line(2)
  await writeFile(path, next.slice(0, -3))
  expect((await reader.readUsageJournalSessions(dir)).skipped).toBe(1)
  await appendFile(path, next.slice(-3) + line(3))
  const read = await reader.readUsageJournalSessions(dir)
  expect(read.skipped).toBe(0)
  expect(read.sessions.get("session")?.snapshots.map(s => s.tokensIn)).toEqual([2, 3])
  expect(starts).toEqual([0, 0, 0])
})

it("reads from zero when a larger file replaces the cached inode", async () => {
  await reader.readUsageJournalSessions(dir)
  const replacement = join(dir, "replacement")
  await writeFile(replacement, line(2) + line(3))
  await rename(replacement, path)
  const read = await reader.readUsageJournalSessions(dir)
  expect(read.sessions.get("session")?.snapshots.map(s => s.tokensIn)).toEqual([2, 3])
  expect(starts).toEqual([0, 0])
})

it("reads from zero when the same inode is rewritten to a larger size", async () => {
  const prefix = Array.from({ length: 10 }, (_, n) => line(n + 10)).join("")
  await writeFile(path, prefix + line(20))
  await reader.readUsageJournalSessions(dir)

  // Keep the first records and put the old byte offset on a valid line
  // boundary so parsing from that offset alone would report no skipped lines.
  await writeFile(path, prefix + line(21) + line(22))
  const read = await reader.readUsageJournalSessions(dir)
  expect(read.skipped).toBe(0)
  expect(read.sessions.get("session")?.snapshots.slice(-2).map(s => s.tokensIn)).toEqual([21, 22])
  expect(starts).toEqual([0, 0])
})

it("parses a cold journal once for readers that arrive together", async () => {
  const reads = await Promise.all(Array.from({ length: 5 }, () => reader.readUsageJournalSessions(dir)))
  expect(starts).toEqual([0])
  const [first] = reads.map(read => read.sessions.get("session")!.snapshots[0])
  for (const read of reads) expect(read.sessions.get("session")!.snapshots[0]).toBe(first)
})

it("gives a reader that waited the records appended meanwhile", async () => {
  const first = reader.readUsageJournalSessions(dir)
  const second = appendFile(path, line(2)).then(() => reader.readUsageJournalSessions(dir))
  await first
  expect((await second).sessions.get("session")?.snapshots.map(s => s.tokensIn)).toEqual([1, 2])
})

it("lets a waiting reader read for itself when the one before it failed", async () => {
  await rm(path)
  const missing = reader.readUsageJournalSessions(dir)
  await writeFile(path, line(3))
  const [, after] = await Promise.all([missing, reader.readUsageJournalSessions(dir)])
  expect(after.sessions.get("session")?.snapshots.map(s => s.tokensIn)).toEqual([3])
})
