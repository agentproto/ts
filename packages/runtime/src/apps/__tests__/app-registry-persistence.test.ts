import { describe, it, expect, afterEach } from "vitest"
import { chmod, stat, writeFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAppRegistry } from "../registry.js"

describe("app-registry persistence", () => {
  let dir: string
  let persistPath: string

  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  })

  it.each(["fresh", "existing"])("survives a registry restart: upsert → new registry from same path → app present (%s)", async (fileState) => {
    dir = await mkdtemp(join(tmpdir(), "app-reg-persist-"))
    persistPath = join(dir, "apps.json")
    if (fileState === "existing") {
      await writeFile(persistPath, "{}")
      await chmod(persistPath, 0o644)
    }

    const reg1 = createAppRegistry({ persist: true, persistPath })
    reg1.upsertApp({
      appId: "@test/persist-check",
      dir: "/tmp/fake-app",
      dataDir: "/tmp/fake-app-data",
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
    })

    if (process.platform !== "win32") expect((await stat(persistPath)).mode & 0o777).toBe(0o600)
    // Create a fresh registry from the same path — simulates daemon restart
    const reg2 = createAppRegistry({ persist: true, persistPath })
    const loaded = reg2.getApp("@test/persist-check")
    expect(loaded).toBeDefined()
    expect(loaded!.appId).toBe("@test/persist-check")
    expect(loaded!.dir).toBe("/tmp/fake-app")
    expect(loaded!.dataDir).toBe("/tmp/fake-app-data")
  })

  it("does not persist when persist: false", async () => {
    dir = await mkdtemp(join(tmpdir(), "app-reg-nopersist-"))
    persistPath = join(dir, "apps.json")

    const reg1 = createAppRegistry({ persist: false, persistPath })
    reg1.upsertApp({
      appId: "@test/no-persist",
      dir: "/tmp/fake-app",
      agents: [],
      workflows: [],
      unvalidatedAgentTools: [],
    })

    // A new registry from the same path should be empty
    const reg2 = createAppRegistry({ persist: true, persistPath })
    expect(reg2.getApp("@test/no-persist")).toBeUndefined()
  })
})
