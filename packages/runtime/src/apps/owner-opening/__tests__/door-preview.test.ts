import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { DoorState } from "../access-door.js"
import { previewTelegramDoor } from "../door-preview.js"

let home: string
const inventoryPath = () => join(home, "apps.json")
const ownerOpening = { enabled: true, telegramIds: ["111"], telegramBotIds: ["999"], closedApps: ["closed"] }
const blocked: DoorState = { switch: "registry", registry: { state: "missing", message: "missing" } }
const open: DoorState = { switch: "absent" }

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "door-preview-"))
  vi.stubEnv("AGENTPROTO_HOME", home)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

describe("previewTelegramDoor", () => {
  it.each([
    ["unreadable JSON", "{"],
    ["an app id containing a lone surrogate", '{"apps":[{"appId":"\\ud800","dir":"/app"}]}'],
  ])("returns an unreadable inventory for %s without writing", (_description, raw) => {
    writeFileSync(inventoryPath(), raw)
    expect(previewTelegramDoor({ ownerOpening }, blocked, open)).toBeUndefined()
    expect(readFileSync(inventoryPath(), "utf8")).toBe(raw)
    expect(readdirSync(home)).toEqual(["apps.json"])
  })

  it("reports only entry changes on apps that the owner-opening service would otherwise accept", () => {
    const raw = JSON.stringify({ apps: [
      { appId: "notes", dir: home },
      { appId: "closed", dir: home },
      { appId: "private", dir: home, access: { remote: false } },
      { appId: "isolated", dir: home },
    ] })
    writeFileSync(inventoryPath(), raw)
    const apps = { ownerOpening, isolated: ["isolated"] }
    expect(previewTelegramDoor(apps, blocked, open)?.changes).toEqual([{ subject: "111", appId: "notes", allowed: true }])
    expect(previewTelegramDoor(apps, open, blocked)?.changes).toEqual([{ subject: "111", appId: "notes", allowed: false }])
    expect(previewTelegramDoor({ ...apps, isolated: "invalid" }, blocked, open)?.changes).toEqual([])
    expect(readFileSync(inventoryPath(), "utf8")).toBe(raw)
    expect(readdirSync(home)).toEqual(["apps.json"])
  })
})
