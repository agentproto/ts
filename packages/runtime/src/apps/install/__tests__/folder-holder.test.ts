import { describe, expect, it } from "vitest"
import { appHoldingFolder } from "../folder-holder.js"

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
