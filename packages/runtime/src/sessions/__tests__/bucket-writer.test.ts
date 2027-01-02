import { afterEach, describe, expect, it } from "vitest"
import { mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bucketSessionsFile, writeBucketSnapshot } from "../../workspace-buckets.js"
import { createBucketWriter } from "../bucket-writer.js"

const dirs: string[] = []
const root = (): string => {
  const d = mkdtempSync(join(tmpdir(), "bucket-writer-"))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

type Row = { id: string; note?: string; nested?: { a: number[]; b: string }; gone?: undefined }
const row = (id: string, extra: Partial<Row> = {}): Row => ({ id, nested: { a: [1, 2], b: 'q"\n\u2028é' }, ...extra })
const SAVED = "2026-12-29T10:00:00.000Z"

async function reference(rows: unknown[]): Promise<string> {
  const r = root()
  await writeBucketSnapshot(r, "ref", { savedAt: SAVED, sessions: rows })
  return readFileSync(bucketSessionsFile(r, "ref"), "utf8")
}

describe("bucket writer", () => {
  it("writes the exact bytes of writeBucketSnapshot for every hot/cold shape", async () => {
    for (const [hot, cold] of [[0, 0], [2, 0], [0, 3], [2, 3]] as const) {
      const rows = [
        ...Array.from({ length: hot }, (_, i) => row(`h${i}`)),
        ...Array.from({ length: cold }, (_, i) => row(`c${i}`, { gone: undefined })),
      ]
      const coldSet = new Set(rows.slice(hot))
      const r = root()
      await createBucketWriter().write(r, "w", SAVED, rows, x => coldSet.has(x as Row))
      expect(readFileSync(bucketSessionsFile(r, "w"), "utf8")).toBe(await reference(rows))
    }
  })

  it("writes the same bytes when cold rows are not at the end (no cache)", async () => {
    const rows = [row("a"), row("b"), row("c")]
    const r = root()
    await createBucketWriter().write(r, "w", SAVED, rows, x => x === rows[0])
    expect(readFileSync(bucketSessionsFile(r, "w"), "utf8")).toBe(await reference(rows))
  })

  it("skips an unchanged bucket and keeps its old savedAt", async () => {
    const r = root()
    const w = createBucketWriter()
    const cold = [row("c0"), row("c1")]
    const isCold = (x: unknown) => cold.includes(x as Row)
    expect(await w.write(r, "w", SAVED, [row("h"), ...cold], isCold)).toBe("written")
    expect(await w.write(r, "w", "2026-12-29T11:00:00.000Z", [row("h"), ...cold], isCold)).toBe("skipped")
    expect(readFileSync(bucketSessionsFile(r, "w"), "utf8")).toContain(SAVED)
  })

  it("rewrites when a hot row changes, reusing the cold text with the same bytes", async () => {
    const r = root()
    const w = createBucketWriter()
    const cold = [row("c0"), row("c1")]
    const isCold = (x: unknown) => cold.includes(x as Row)
    await w.write(r, "w", SAVED, [row("h"), ...cold], isCold)
    expect(w.coldTextBytes()).toBe(0) // a first write keeps no text
    const rows = [row("h", { note: "changed" }), ...cold]
    expect(await w.write(r, "w", SAVED, rows, isCold)).toBe("written")
    expect(w.coldTextBytes()).toBeGreaterThan(0)
    const rows2 = [row("h", { note: "again" }), ...cold]
    expect(await w.write(r, "w", SAVED, rows2, isCold)).toBe("written")
    expect(readFileSync(bucketSessionsFile(r, "w"), "utf8")).toBe(await reference(rows2))
  })

  it("rewrites when a cold row is replaced, added or removed", async () => {
    const r = root()
    const w = createBucketWriter()
    let cold = [row("c0"), row("c1")]
    const isCold = (x: unknown) => cold.includes(x as Row)
    await w.write(r, "w", SAVED, cold, isCold)
    for (const next of [[row("c0"), cold[1]!], [cold[0]!], [cold[0]!, cold[1]!, row("c2")]]) {
      cold = next
      expect(await w.write(r, "w", SAVED, cold, isCold)).toBe("written")
      expect(readFileSync(bucketSessionsFile(r, "w"), "utf8")).toBe(await reference(cold))
    }
  })

  it("takes the full path when the file disappeared", async () => {
    const r = root()
    const w = createBucketWriter()
    const rows = [row("a")]
    await w.write(r, "w", SAVED, rows, () => false)
    unlinkSync(bucketSessionsFile(r, "w"))
    expect(await w.write(r, "w", SAVED, rows, () => false)).toBe("written")
    expect(readFileSync(bucketSessionsFile(r, "w"), "utf8")).toBe(await reference(rows))
  })

  it("takes the full path when another process changed the file (size or mtime)", async () => {
    const r = root()
    const w = createBucketWriter()
    const rows = [row("a")]
    await w.write(r, "w", SAVED, rows, () => false)
    const file = bucketSessionsFile(r, "w")
    writeFileSync(file, readFileSync(file, "utf8") + " ")
    expect(await w.write(r, "w", SAVED, rows, () => false)).toBe("written")
    expect(readFileSync(file, "utf8")).toBe(await reference(rows))
    const st = statSync(file)
    utimesSync(file, st.atime, new Date(st.mtimeMs + 5000))
    expect(await w.write(r, "w", SAVED, rows, () => false)).toBe("written")
  })

  it("releases cold text after idle and over the byte ceiling, keeping skip decisions", async () => {
    const r = root()
    const w = createBucketWriter({ idleMs: 10, maxColdBytes: 1 })
    const cold = [row("c0")]
    const isCold = (x: unknown) => cold.includes(x as Row)
    await w.write(r, "a", SAVED, [row("h1"), ...cold], isCold)
    await w.write(r, "a", SAVED, [row("h2"), ...cold], isCold)
    expect(w.coldTextBytes()).toBe(0)
    const w2 = createBucketWriter({ idleMs: 10 })
    await w2.write(r, "b", SAVED, [row("h1"), ...cold], isCold)
    await w2.write(r, "b", SAVED, [row("h2"), ...cold], isCold)
    expect(w2.coldTextBytes()).toBeGreaterThan(0)
    await new Promise(res => setTimeout(res, 60))
    expect(w2.coldTextBytes()).toBe(0)
    const same = [row("h2"), ...cold]
    await w2.write(r, "b", SAVED, same, isCold)
    expect(await w2.write(r, "b", SAVED, same, isCold)).toBe("skipped")
  })

  it("keeps a registry larger than 32 MB of cold text between two writes", async () => {
    const r = root()
    const w = createBucketWriter()
    const cold = Array.from({ length: 40 }, (_, i) => row(`c${i}`, { note: "x".repeat(1024 * 1024) }))
    const isCold = (x: unknown) => cold.includes(x as Row)
    await w.write(r, "w", SAVED, [row("h"), ...cold], isCold)
    await w.write(r, "w", SAVED, [row("h2"), ...cold], isCold)
    expect(w.coldTextBytes()).toBeGreaterThan(32 * 1024 * 1024)
    expect(readFileSync(bucketSessionsFile(r, "w"), "utf8")).toBe(await reference([row("h2"), ...cold]))
    w.reset()
  })

  it("does not remember a write that failed", async () => {
    const r = root()
    const w = createBucketWriter()
    writeFileSync(join(r, "w"), "not a dir")
    await expect(w.write(r, "w", SAVED, [row("a")], () => false)).rejects.toThrow()
    unlinkSync(join(r, "w"))
    expect(await w.write(r, "w", SAVED, [row("a")], () => false)).toBe("written")
  })
})
