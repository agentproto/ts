import { writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { createAppRegistry } from "../apps/registry.js"
import { createAppServiceStore, type AppServiceOwner } from "../apps/services.js"
import { reensureInstalledAppServicesOnBoot } from "../apps/reconcile-boot.js"
import { createSessionsRegistry } from "../sessions/sessions.js"

const owner: AppServiceOwner = {
  appId: "@test/service-app",
  name: "web",
  entry: "node server.js",
  sessionId: "sess_service",
  startedAt: "2025-01-01T00:00:00.000Z",
}

function setup(savedRegistry?: string) {
  const persistPath = join(homedir(), "apps.json")
  if (savedRegistry !== undefined) writeFileSync(persistPath, savedRegistry)
  const appRegistry = createAppRegistry({ persistPath })
  const serviceStore = createAppServiceStore({ persist: false })
  serviceStore.upsert(owner)
  const registry = createSessionsRegistry({ persist: false })
  const killServiceOwner = vi.fn()
  const run = () => reensureInstalledAppServicesOnBoot({ appRegistry, serviceStore, registry, killServiceOwner })
  return { appRegistry, killServiceOwner, run, serviceStore }
}

describe("app service reconciliation at boot", () => {
  it.each([undefined, "{", "{}"])("preserves owners without an authoritative registry (%s)", async saved => {
    const { run, killServiceOwner, serviceStore } = setup(saved)
    await run()
    expect(killServiceOwner).not.toHaveBeenCalled()
    expect(serviceStore.list()).toEqual([owner])
  })

  it("preserves an installed app's owners when its directory is missing", async () => {
    const { appRegistry, run, killServiceOwner, serviceStore } = setup(JSON.stringify({
      apps: [{ appId: owner.appId, dir: join(homedir(), "missing-app") }],
    }))
    expect(appRegistry.listIssues()).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "dir-missing", appId: owner.appId }),
    ]))
    await run()
    expect(killServiceOwner).not.toHaveBeenCalled()
    expect(serviceStore.list()).toEqual([owner])
  })

  it("removes service owners whose app is absent from a parsed registry", async () => {
    const { run, killServiceOwner, serviceStore } = setup('{"apps":[]}')
    await run()
    expect(killServiceOwner).toHaveBeenCalledExactlyOnceWith(owner)
    expect(serviceStore.list()).toEqual([])
  })
})
