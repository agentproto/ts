import { randomBytes } from "node:crypto"
import { rename, unlink, writeFile } from "node:fs/promises"

/**
 * Write `data` to `path` atomically: the body goes to a sibling temp file that is renamed over the
 * target, so a concurrent reader sees the previous complete file or the new one, never the empty or
 * partial file a direct `writeFile` leaves while it truncates and writes. The temp file is created
 * with `mode` (owner-only by default) and removed if the write or the rename fails, which is then
 * rethrown. Not durable (no fsync): callers are best-effort stores.
 */
export async function writeFileAtomic(path: string, data: string, mode = 0o600): Promise<void> {
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`
  try {
    await writeFile(tmp, data, { mode })
    await rename(tmp, path)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}
