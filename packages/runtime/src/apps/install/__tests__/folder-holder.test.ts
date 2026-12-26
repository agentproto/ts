import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { appHoldingFolder, inspectLeftoverFolder } from "../folder-holder.js"

const app = (appId: string, dir: string) => ({ appId, dir })

describe("appHoldingFolder", () => {
  const apps = [app("@acme/other", "/state/apps/notes"), app("@acme/sub", "/state/apps/pack/sub"), app("@acme/self", "/state/apps/self")]

  it("finds the app whose folder is the target", () => {
    expect(appHoldingFolder(apps, "/state/apps/notes", "@acme/notes")?.appId).toBe("@acme/other")
  })

  it("finds an app whose folder lies inside the target", () => {
    expect(appHoldingFolder(apps, "/state/apps/pack", "@acme/pack")?.appId).toBe("@acme/sub")
  })

  it("does not take the asked app itself, nor a folder that only shares a name prefix", () => {
    expect(appHoldingFolder(apps, "/state/apps/self", "@acme/self")).toBeUndefined()
    expect(appHoldingFolder(apps, "/state/apps/note", "@acme/note")).toBeUndefined()
    expect(appHoldingFolder(apps, "/state/apps/notes-2", "@acme/notes-2")).toBeUndefined()
  })

  it("resolves the target before comparing", () => {
    expect(appHoldingFolder(apps, "/state/apps/x/../notes", "@acme/notes")?.appId).toBe("@acme/other")
  })

  it("finds nothing when no app is installed", () => {
    expect(appHoldingFolder([], "/state/apps/notes", "@acme/notes")).toBeUndefined()
  })
})

describe("inspectLeftoverFolder", () => {
  const root = mkdtempSync(join(tmpdir(), "leftover-"))
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  const folder = join(root, "notes")
  mkdirSync(join(folder, "data"), { recursive: true })
  const base = { folder, appDir: folder, appId: "@acme/notes", dataDir: undefined as string | undefined }

  it("a folder whose APP.md names the same app is ours", async () => {
    expect(await inspectLeftoverFolder({ ...base, readIdentity: async () => ({ id: "@acme/notes" }) })).toEqual({ kind: "ours" })
  })

  it("an unreadable APP.md, or another app's, is foreign", async () => {
    expect(await inspectLeftoverFolder({ ...base, readIdentity: async () => undefined })).toEqual({ kind: "foreign", folder })
    expect(await inspectLeftoverFolder({ ...base, readIdentity: async () => ({ id: "@acme/other" }) })).toEqual({ kind: "foreign", folder })
  })

  it("an existing data folder inside the folder is named, one outside or missing is not", async () => {
    const same = { ...base, readIdentity: async () => ({ id: "@acme/notes" }) }
    expect(await inspectLeftoverFolder({ ...same, dataDir: join(folder, "data") })).toEqual({ kind: "data-inside", folder, data: join(folder, "data") })
    expect(await inspectLeftoverFolder({ ...same, dataDir: join(folder, "not-there") })).toEqual({ kind: "ours" })
    expect(await inspectLeftoverFolder({ ...same, dataDir: join(root, "elsewhere") })).toEqual({ kind: "ours" })
  })
})
