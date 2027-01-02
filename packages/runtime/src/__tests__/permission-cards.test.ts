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

import type { StoredPermissionCard } from "@agentproto/reach-telegram"

import { filePermissionCardStore, permissionCardsPath, PERMISSION_CARDS_FILE } from "../reach/permission-cards.js"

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

describe("two writers, one file", () => {
  it("neither loses the other's card, and neither resurrects a closed one", async () => {
    // Two bridges (or two daemons) sharing this store: each announces one card at the same moment, then one closes its own.
    const home = await mkdtemp(join(tmpdir(), "cards-race-"))
    try {
      const path = join(home, "permission-telegram-cards.json")
      const one = filePermissionCardStore(path)
      const two = filePermissionCardStore(path)
      const card = (id: string): StoredPermissionCard => ({ permissionId: id, token: `tok_${id}`, messageId: 1, text: id })
      await Promise.all([
        one.merge?.(current => [...current, card("a")]),
        two.merge?.(current => [...current, card("b")]),
      ])
      // Both cards are there: the merge reads inside its own lock, so the second writer sees the first one's card.
      const after = (await one.load()).map(c => c.permissionId).sort()
      expect(after).toEqual(["a", "b"])

      // One closes its card while the other announces another: the closed one does not come back.
      await Promise.all([
        one.merge?.(current => current.filter(c => c.permissionId !== "a")),
        two.merge?.(current => [...current, card("c")]),
      ])
      expect((await one.load()).map(c => c.permissionId).sort()).toEqual(["b", "c"])
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})
