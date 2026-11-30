/**
 * Which of a request's resolved attachments a Telegram chat can carry, and as
 * what: an image small enough to stay readable goes as a photo, everything
 * else as a document. The names, the path checks and the size cap live in
 * `@agentproto/reach`'s attachment module — this is only the Telegram
 * rendering choice on top of it.
 */

import { open } from "node:fs/promises"

import type { AttachmentFile } from "@agentproto/reach"

/** Bot API limits for an upload: 10 MB as a photo, 50 MB as a document. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024
// Telegram scales a photo down to 1280 px on its long side, which makes a
// full-page capture unreadable: past these bounds an image goes as a document.
const MAX_PHOTO_SIDE = 2560
const MAX_PHOTO_RATIO = 3
const PHOTO_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp"])

/** Width and height of a PNG, read from its IHDR chunk. */
async function pngSize(path: string): Promise<{ width: number; height: number } | undefined> {
  let handle
  try {
    handle = await open(path, "r")
    const head = Buffer.alloc(24)
    const { bytesRead } = await handle.read(head, 0, 24, 0)
    if (bytesRead < 24 || head.readUInt32BE(0) !== 0x89504e47 || head.toString("latin1", 12, 16) !== "IHDR") {
      return undefined
    }
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) }
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** How Telegram can carry one resolved file. */
export async function attachmentKind(file: Pick<AttachmentFile, "path" | "name" | "size">): Promise<"photo" | "document"> {
  const ext = file.name.slice(file.name.lastIndexOf(".") + 1).toLowerCase()
  if (!PHOTO_EXTENSIONS.has(ext) || file.size > MAX_PHOTO_BYTES) return "document"
  const dims = ext === "png" ? await pngSize(file.path) : undefined
  if (dims) {
    const long = Math.max(dims.width, dims.height)
    const short = Math.max(1, Math.min(dims.width, dims.height))
    if (long > MAX_PHOTO_SIDE || long / short > MAX_PHOTO_RATIO) return "document"
  }
  return "photo"
}
