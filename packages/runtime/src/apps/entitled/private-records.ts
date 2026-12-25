/**
 * EXPERIMENTAL. A folder of small private JSON records, one file per id,
 * readable by the user only (folder 0700, files 0600; the modes have no effect
 * on Windows, where the folder inherits the rights of the user's profile).
 *
 * The file name is a digest of the id, so an id read from a catalog can neither
 * leave the folder nor collide with another one on a file system that ignores
 * case. The id is kept inside the record and compared on read.
 */

import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { chmod, mkdir, open, rm } from "node:fs/promises"
import { join } from "node:path"
import { writeFileDurable } from "../../durable-file.js"

const MAX_RECORD_BYTES = 256 * 1024

export type RecordRead =
  | { readonly status: "absent" }
  /** Present but not usable (damaged, a link, too large, not readable). Says
   *  nothing of the content: a parser's message would quote it. */
  | { readonly status: "unreadable" }
  | { readonly status: "ok"; readonly value: Readonly<Record<string, unknown>> }

export interface PrivateRecords {
  read(id: string): Promise<RecordRead>
  /** Create or replace the record, atomically. */
  write(id: string, value: Readonly<Record<string, unknown>>): Promise<void>
  /** Whether there was one. */
  remove(id: string): Promise<boolean>
}

export function recordFileName(id: string): string {
  return `${createHash("sha256").update(id, "utf8").digest("hex")}.json`
}

export function createPrivateRecords(dir: string): PrivateRecords {
  const pathOf = (id: string): string => join(dir, recordFileName(id))
  return {
    async read(id) {
      try {
        // O_NOFOLLOW is undefined on Windows.
        const file = await open(pathOf(id), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        try {
          const info = await file.stat()
          if (!info.isFile() || info.size > MAX_RECORD_BYTES) return { status: "unreadable" }
          const value: unknown = JSON.parse(await file.readFile("utf8"))
          if (typeof value !== "object" || value === null || (value as { id?: unknown }).id !== id) return { status: "unreadable" }
          return { status: "ok", value: value as Record<string, unknown> }
        } finally {
          await file.close()
        }
      } catch (err) {
        return { status: (err as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable" }
      }
    },
    async write(id, value) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      // `mkdir` leaves the mode of a folder that already exists.
      await chmod(dir, 0o700)
      await writeFileDurable(pathOf(id), `${JSON.stringify({ ...value, id })}\n`, { mode: 0o600 })
    },
    async remove(id) {
      try {
        await rm(pathOf(id))
        return true
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return false
        throw err
      }
    },
  }
}
