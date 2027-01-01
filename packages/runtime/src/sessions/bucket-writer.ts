import { createHash } from "node:crypto"
import { stat } from "node:fs/promises"
import { dirname } from "node:path"

import { bucketSessionsFile, writeBucketText } from "../workspace-buckets.js"
import { sealKeyFingerprint, sealRow } from "./sessions-at-rest.js"

/** Idle time after a bucket's last write before its cold text is released. */
export const BUCKET_COLD_TEXT_IDLE_MS = 30_000
/** Byte ceiling of all cold text kept off-heap at once; older buckets go first. */
export const BUCKET_COLD_TEXT_MAX_BYTES = 128 * 1024 * 1024

/** What the last successful write of a bucket left on disk. */
interface Written {
  /** The cold rows (same objects) that write contained, in order. */
  cold: readonly object[]
  /** SHA-1 of the serialized hot rows. `savedAt` is excluded. */
  hotDigest: string
  size: number
  mtimeMs: number
  ino: number
}

interface ColdText {
  cold: readonly object[]
  /** Sealed text of those rows, under the key named by `keyId`. */
  text: Buffer
  keyId: string
}

export interface BucketWriteStats {
  skipped: number
  written: number
}

/** `JSON.stringify(row, null, 2)` as it appears inside `sessions` of a bucket file. */
const rowText = (row: unknown, home: string): string =>
  "    " + JSON.stringify(sealRow(row, home), null, 2).replaceAll("\n", "\n    ")

/** What a change to a row is judged on: the row's own text, before sealing.
 *  Sealing uses a fresh random IV on every write, so the sealed text differs
 *  even when the row did not — it cannot answer "unchanged". */
const changeText = (row: unknown): string => JSON.stringify(row, null, 2)

const SEPARATOR = Buffer.from(",\n", "utf8")

/** The rows' sealed text, comma-joined, as UTF-8. Each row string is turned
 *  into bytes (off the heap) as soon as it exists, so the heap never holds more
 *  than one row of the file, whatever the size of the registry. */
const rowsBytes = (rows: readonly unknown[], home: string): Buffer => {
  const parts: Buffer[] = []
  for (const row of rows) {
    if (parts.length > 0) parts.push(SEPARATOR)
    parts.push(Buffer.from(rowText(row, home), "utf8"))
  }
  return Buffer.concat(parts)
}

/** Digest of the rows' unsealed text, fed row by row for the same reason. */
const rowsDigestOf = (rows: readonly unknown[]): string => {
  const hash = createHash("sha1")
  rows.forEach((row, i) => {
    if (i > 0) hash.update(SEPARATOR)
    hash.update(changeText(row))
  })
  return hash.digest("hex")
}

/**
 * Writes the per-workspace registry files, byte for byte what
 * `writeBucketSnapshot` writes, without redoing work that did not change.
 *
 * - A bucket is skipped only when its hot rows are unchanged (a digest of their
 *   text, which is stable across sealings), its cold rows are the same objects in
 *   the same order, AND the file on disk still has the size, mtime and inode of
 *   our last write. A missing or touched file takes the full write.
 * - The cold rows of a bucket are serialized once into a Buffer (off the heap),
 *   reused while they are unchanged, evicted oldest first past a byte ceiling and
 *   released after an idle delay. Only the digest and the row references stay.
 *   The ceiling has to exceed the largest bucket: below it, that bucket is
 *   serialized again from scratch on every write.
 * - No string of the whole file, or of all its rows, is ever built.
 *
 * `savedAt` of a skipped bucket keeps its old value; nothing reads it back.
 */
export function createBucketWriter(opts: { idleMs?: number; maxColdBytes?: number } = {}) {
  const written = new Map<string, Written>()
  const coldText = new Map<string, ColdText>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const stats: BucketWriteStats = { skipped: 0, written: 0 }

  const coldBytes = (): number => {
    let n = 0
    for (const c of coldText.values()) n += c.text.length
    return n
  }
  const scheduleRelease = (): void => {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (coldText.size === 0) return
    timer = setTimeout(() => {
      timer = undefined
      coldText.clear()
    }, opts.idleMs ?? BUCKET_COLD_TEXT_IDLE_MS)
    timer.unref?.()
  }
  const same = (a: readonly object[], b: readonly object[]): boolean =>
    a.length === b.length && a.every((row, i) => row === b[i])

  return {
    stats,
    /** Cold text currently held, in bytes (diagnostics, tests). */
    coldTextBytes: coldBytes,
    /** Drop everything remembered, so the next write of every bucket is a full one. */
    reset(): void {
      written.clear()
      coldText.clear()
      if (timer) clearTimeout(timer)
      timer = undefined
    },
    /**
     * Write one bucket. `isCold(row)` says whether a row is an unchanging object
     * of the history tier; cold rows must come after every other row, otherwise
     * the bucket is written whole without any cache.
     */
    async write(
      root: string,
      slug: string,
      savedAt: string,
      rows: readonly unknown[],
      isCold: (row: unknown) => boolean,
    ): Promise<"skipped" | "written"> {
      let firstCold = rows.length
      while (firstCold > 0 && isCold(rows[firstCold - 1])) firstCold--
      const contiguous = !rows.slice(0, firstCold).some(isCold)
      const hotRows = contiguous ? rows.slice(0, firstCold) : rows
      const cold = (contiguous ? rows.slice(firstCold) : []) as object[]
      const home = dirname(root)
      // The key is part of what changed: the same rows sealed under a rotated
      // key are different bytes, and skipping that write would leave the old
      // ciphertext on disk while this process holds the plaintext.
      const rowsDigest = rowsDigestOf(hotRows)
      const digestFor = (keyId: string): string =>
        createHash("sha1").update(`${keyId}\n${rowsDigest}`).digest("hex")

      const target = bucketSessionsFile(root, slug)
      const last = written.get(slug)
      if (last && last.hotDigest === digestFor(sealKeyFingerprint(home)) && same(last.cold, cold)) {
        const now = await stat(target).catch(() => undefined)
        if (now && now.size === last.size && now.mtimeMs === last.mtimeMs && now.ino === last.ino) {
          stats.skipped++
          return "skipped"
        }
      }

      const hot = rowsBytes(hotRows, home)
      // Read after sealing: the first write of a home is what creates the key,
      // and the digest recorded for it has to name the key it was sealed under.
      const keyId = sealKeyFingerprint(home)
      const hotDigest = digestFor(keyId)

      let coldPart: Buffer | undefined
      if (cold.length > 0) {
        const cached = coldText.get(slug)
        if (cached && cached.keyId === keyId && same(cached.cold, cold)) {
          coldPart = cached.text
        } else {
          coldPart = rowsBytes(cold, home)
          coldText.delete(slug)
          // Only a bucket that is being rewritten is worth keeping text for:
          // the first write of every bucket after boot would otherwise fill it.
          if (last) {
            coldText.set(slug, { cold, text: coldPart, keyId })
            const max = opts.maxColdBytes ?? BUCKET_COLD_TEXT_MAX_BYTES
            for (const key of [...coldText.keys()]) {
              if (coldBytes() <= max) break
              coldText.delete(key)
            }
          }
        }
      } else {
        coldText.delete(slug)
      }

      const head = `{\n  "savedAt": ${JSON.stringify(savedAt)},\n  "sessions": `
      const buf =
        hotRows.length === 0 && !coldPart
          ? Buffer.from(`${head}[]\n}\n`, "utf8")
          : Buffer.concat([
              Buffer.from(`${head}[\n`, "utf8"),
              hot,
              ...(coldPart && hotRows.length > 0 ? [SEPARATOR] : []),
              coldPart ?? Buffer.alloc(0),
              Buffer.from("\n  ]\n}\n", "utf8"),
            ])
      await writeBucketText(root, slug, buf)
      const after = await stat(target).catch(() => undefined)
      if (after) written.set(slug, { cold, hotDigest, size: after.size, mtimeMs: after.mtimeMs, ino: after.ino })
      else written.delete(slug)
      stats.written++
      scheduleRelease()
      return "written"
    },
  }
}
