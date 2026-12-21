import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { readTailRecords } from "../tail-records.js"

let dir: string
let file: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tail-records-"))
  file = join(dir, "events.jsonl")
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const lines = (n: number, pad = 0): string =>
  Array.from({ length: n }, (_, i) => JSON.stringify({ seq: i + 1, pad: "x".repeat(pad) })).join("\n") + "\n"

describe("readTailRecords", () => {
  it("returns the last N records oldest first, with hasMore", async () => {
    await writeFile(file, lines(10))
    const { records, hasMore } = await readTailRecords(file, 3)
    expect(records.map(r => r.seq)).toEqual([8, 9, 10])
    expect(hasMore).toBe(true)
  })

  it("returns everything with hasMore=false when N covers the file", async () => {
    await writeFile(file, lines(4))
    const { records, hasMore } = await readTailRecords(file, 10)
    expect(records.map(r => r.seq)).toEqual([1, 2, 3, 4])
    expect(hasMore).toBe(false)
    expect((await readTailRecords(file, 4)).hasMore).toBe(false)
  })

  it("reads across several 64 KiB chunks and never returns a cut line", async () => {
    await writeFile(file, lines(400, 1000))
    const { records, hasMore } = await readTailRecords(file, 250)
    expect(records).toHaveLength(250)
    expect(records[0]?.seq).toBe(151)
    expect(records[249]?.seq).toBe(400)
    expect(hasMore).toBe(true)
  })

  it("skips non-JSON lines and handles a missing trailing newline", async () => {
    await writeFile(file, `${JSON.stringify({ seq: 1 })}\nnot json\n${JSON.stringify({ seq: 2 })}`)
    const { records } = await readTailRecords(file, 5)
    expect(records.map(r => r.seq)).toEqual([1, 2])
  })

  it("returns no records for a non-positive count", async () => {
    await writeFile(file, lines(3))
    expect(await readTailRecords(file, 0)).toEqual({ records: [], hasMore: true })
  })

  it("rejects ENOENT for a missing file", async () => {
    await expect(readTailRecords(join(dir, "nope"), 1)).rejects.toMatchObject({ code: "ENOENT" })
  })
})
