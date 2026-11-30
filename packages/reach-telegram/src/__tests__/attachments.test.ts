/**
 * Which resolved attachment a Telegram chat carries as a photo and which as a
 * document: the rendering choice this package adds on top of the shared
 * resolver in `@agentproto/reach`.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { attachmentKind, MAX_PHOTO_BYTES } from "../attachments.js"

describe("attachmentKind", () => {
  let base: string

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "tg-att-")))
  })
  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  const png = (name: string, width: number, height: number, bytes = 64) => {
    const head = Buffer.alloc(24)
    head.writeUInt32BE(0x89504e47, 0)
    head.write("IHDR", 12, "latin1")
    head.writeUInt32BE(width, 16)
    head.writeUInt32BE(height, 20)
    const file = join(base, name)
    writeFileSync(file, Buffer.concat([head, Buffer.alloc(Math.max(0, bytes - 24))]))
    return file
  }

  it("an ordinary image goes as a photo", async () => {
    const path = png("small.png", 800, 600)
    expect(await attachmentKind({ path, name: "small.png", size: 64 })).toBe("photo")
  })

  it("an image past the photo size cap goes as a document", async () => {
    const path = png("big.png", 800, 600)
    expect(await attachmentKind({ path, name: "big.png", size: MAX_PHOTO_BYTES + 1 })).toBe("document")
  })

  it("a too-tall PNG (a full-page capture) goes as a document, not a scaled photo", async () => {
    // A 1000 x 9000 PNG header: too tall to be readable as a Telegram photo.
    const path = png("full-page.png", 1000, 9000)
    expect(await attachmentKind({ path, name: "full-page.png", size: 64 })).toBe("document")
  })

  it("a non-image always goes as a document", async () => {
    expect(await attachmentKind({ path: join(base, "x.pdf"), name: "cv.pdf", size: 10 })).toBe("document")
  })
})
