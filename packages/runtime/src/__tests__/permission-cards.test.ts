/**
 * The file that lets a restarted daemon close the Telegram cards whose request
 * is gone. It is a convenience, never a source of truth: a missing or damaged
 * file reads as "no open card", and only well-formed entries are kept.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { filePermissionCardStore, permissionCardsPath, PERMISSION_CARDS_FILE } from "../approvals/permission-cards.js"

let dir: string
let path: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "perm-cards-"))
  path = join(dir, "permission-telegram-cards.json")
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe("the open permission cards on disk", () => {
  it("keeps what it is given, and reads it back", async () => {
    const store = filePermissionCardStore(path)
    expect(await store.load()).toEqual([])
    const cards = [{ permissionId: "per_1", token: "tok", messageId: 12, text: "Approval needed" }]
    await store.save(cards)
    expect(await store.load()).toEqual(cards)
    expect(await store.save([]).then(() => store.load())).toEqual([])
  })

  it("writes the file readable by its owner only", async () => {
    const store = filePermissionCardStore(path)
    await store.save([{ permissionId: "per_1", token: "tok", messageId: 1, text: "x" }])
    expect(readFileSync(path, "utf8")).toContain('"version": 1')
    const { mode } = await import("node:fs/promises").then(fs => fs.stat(path))
    expect(mode & 0o777).toBe(0o600)
  })

  it("reads a damaged file as no card at all, never as a trusted one", async () => {
    await writeFile(path, "{ not json")
    expect(await filePermissionCardStore(path).load()).toEqual([])
    await writeFile(path, JSON.stringify({ version: 1, cards: [{ permissionId: "per_1" }, null, 3] }))
    expect(await filePermissionCardStore(path).load()).toEqual([])
  })

  it("is a named file of the daemon home", () => {
    expect(permissionCardsPath("/home/x")).toBe(join("/home/x", PERMISSION_CARDS_FILE))
    expect(PERMISSION_CARDS_FILE).toBe("permission-telegram-cards.json")
  })
})
