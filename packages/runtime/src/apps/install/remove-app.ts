import { getDeviceAccessStore } from "../../devices/access.js"
import { releaseAppImportBinding, type ImportStore } from "../import-binding.js"
import type { AppRegistry } from "../registry.js"
import { removeAppServiceOwners, type AppServiceOwner, type AppServiceStore } from "../services.js"
import type { AppServiceExposer } from "../service-expose.js"
import { unregisterAppWorkspace } from "../workspace.js"

/** What removing an installed app touches. */
export interface RemoveAppDeps {
  readonly appRegistry: AppRegistry
  readonly serviceStore: AppServiceStore
  readonly killOwner: (owner: AppServiceOwner) => Promise<void>
  readonly serviceExposer: AppServiceExposer | undefined
  readonly workspacesConfigPath: string | undefined
  readonly importStore: ImportStore | undefined
  readonly onAppsChanged: (() => void) | undefined
}

export type RemoveAppResult = { ok: true; appId: string; services: string[] } | { ok: false; error: string }

/** The body of `app_uninstall`: refuse an applied app or one with a running run, else remove the record and what hangs off it. */
export async function removeInstalledApp(deps: RemoveAppDeps, appId: string): Promise<RemoveAppResult> {
  const { appRegistry } = deps
  const applied = appRegistry.listApplied().filter(m => m.appId === appId)
  if (applied.length > 0) {
    return {
      ok: false,
      error:
        `app_uninstall: app "${appId}" is applied to scope(s) ` +
        `${applied.map(m => m.scopeId).join(", ")} — unapply from scopes first.`,
    }
  }

  const runningRuns = appRegistry.listRuns().filter(r => r.appId === appId && r.status === "running")
  if (runningRuns.length > 0) {
    return {
      ok: false,
      error:
        `app_uninstall: app "${appId}" has running app_run(s) ` +
        `${runningRuns.map(r => r.appRunId).join(", ")} — stop app runs first.`,
    }
  }

  const removed = appRegistry.removeApp(appId)
  if (!removed) return { ok: false, error: `app_uninstall: no installed app "${appId}".` }
  // Devices keep no access to a removed app (one left with nothing is revoked).
  getDeviceAccessStore().dropApp(appId)
  // Kill every service owner (session + recorded pid) and drop its
  // ownership record — otherwise a reinstall spawns a second owner for a
  // service still running from the old install.
  const killedServices = await removeAppServiceOwners({
    store: deps.serviceStore,
    appId: removed.appId,
    killOwner: deps.killOwner,
    ...(deps.serviceExposer ? { exposer: deps.serviceExposer } : {}),
  })
  await unregisterAppWorkspace(removed.appId, deps.workspacesConfigPath)
  if (deps.importStore) {
    await releaseAppImportBinding(deps.importStore, removed.appId).catch(err =>
      console.warn(`[app-imports] could not release imports of "${removed.appId}": ${err instanceof Error ? err.message : String(err)}`),
    )
  }
  deps.onAppsChanged?.()
  return { ok: true, appId: removed.appId, services: killedServices }
}
