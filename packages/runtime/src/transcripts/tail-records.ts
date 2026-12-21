import { open } from "node:fs/promises"

const CHUNK_BYTES = 64 * 1024

/**
 * The last `count` records of an `events.jsonl` file, oldest first, read from
 * the end of the file so a long transcript is never scanned from the start.
 * `hasMore` says whether older records exist before the first one returned.
 * A missing file throws the underlying `ENOENT`; lines that are not JSON
 * objects are skipped.
 */
export async function readTailRecords(
  path: string,
  count: number,
): Promise<{ records: Record<string, unknown>[]; hasMore: boolean }> {
  const fh = await open(path, "r")
  try {
    const { size } = await fh.stat()
    if (count <= 0) return { records: [], hasMore: size > 0 }
    let pos = size
    let buf = Buffer.alloc(0)
    // Lines needed: `count` records plus one extra newline so the oldest
    // wanted line is known to start at a line boundary (or the file start).
    while (pos > 0 && countNewlines(buf) <= count) {
      const len = Math.min(CHUNK_BYTES, pos)
      pos -= len
      const chunk = Buffer.alloc(len)
      await fh.read(chunk, 0, len, pos)
      buf = Buffer.concat([chunk, buf])
    }
    let text = buf.toString("utf8")
    // At pos > 0 the first line may be cut mid-record: drop it.
    if (pos > 0) text = text.slice(text.indexOf("\n") + 1)
    const lines = text.split("\n").filter(l => l.trim().length > 0)
    const hasMore = pos > 0 || lines.length > count
    const records: Record<string, unknown>[] = []
    for (const line of lines.slice(-count)) {
      try {
        const rec: unknown = JSON.parse(line)
        if (typeof rec === "object" && rec !== null && !Array.isArray(rec)) {
          records.push(rec as Record<string, unknown>)
        }
      } catch {
        continue
      }
    }
    return { records, hasMore }
  } finally {
    await fh.close()
  }
}

function countNewlines(buf: Buffer): number {
  let n = 0
  for (let i = buf.indexOf(10); i !== -1; i = buf.indexOf(10, i + 1)) n++
  return n
}
