import { parseAppServices, removeAppServiceOwners, type AppService } from "./services.js"
import { buildAppServiceEnsurer, createServiceOwnerKiller, readAppRefs, type AppServiceEnsurerDeps } from "./tools.js"

/** Result of the boot-time app-service re-ensure (`reensureInstalledAppServicesOnBoot`). */
export interface AppServiceBootReensureResult {
  /** Installed apps that declared a non-empty `services:` block. */
  apps: number
  /** Owners freshly spawned across those apps. */
  spawned: number
  /** Manifest validation, owner cleanup, service startup, and tunnel errors, prefixed with the app ID. */
  errors: string[]
}

/**
 * Reconcile service owners after the daemon's session resume passes.
 * Clean up owners of uninstalled apps when the persisted registry establishes
 * their absence. For installed apps with a readable service declaration,
 * retire obsolete owners and force-replace the owners of declared services.
 * Apps whose manifest cannot be read or whose services are invalid keep their
 * owners. The app registry and service store are shared across workspace buckets.
 */
export async function reensureInstalledAppServicesOnBoot(
  deps: AppServiceEnsurerDeps,
): Promise<AppServiceBootReensureResult> {
  const ensureServices = buildAppServiceEnsurer(deps)
  let apps = 0
  let spawned = 0
  const errors: string[] = []
  const ownerAppIds = new Set(deps.serviceStore.list().map(owner => owner.appId))
  const killOwner = createServiceOwnerKiller(deps.registry, deps.killServiceOwner)
  const removeOwners = async (appId: string, shouldRemove: () => boolean | Promise<boolean>): Promise<void> => {
    try {
      const removed = await removeAppServiceOwners({
        appId,
        store: deps.serviceStore,
        killOwner,
        shouldRemove,
        ...(deps.exposer !== undefined ? { exposer: deps.exposer } : {}),
      })
      if (removed.length > 0) console.warn(`[app-services] removed obsolete owners of app "${appId}": ${removed.join(", ")}`)
    } catch (err) {
      errors.push(`${appId}: owner cleanup: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (deps.appRegistry.loadStatus === "parsed") {
    for (const appId of ownerAppIds) {
      const isUninstalled = () => !deps.appRegistry.hasAppRecord(appId)
      if (isUninstalled()) await removeOwners(appId, isUninstalled)
    }
  } else if (ownerAppIds.size > 0) {
    console.warn(`[app-services] skipped uninstalled-app owner cleanup: app registry is ${deps.appRegistry.loadStatus}`)
  }

  for (const app of deps.appRegistry.listApps()) {
    let services: readonly AppService[]
    let manifestId: unknown
    try {
      const refs = await readAppRefs(app.dir)
      manifestId = refs.id
      const parsed = parseAppServices(refs.services)
      if (parsed.errors.length > 0) {
        for (const error of parsed.errors) errors.push(`${app.appId}: ${error}`)
        continue
      }
      services = parsed.services
    } catch {
      // Unreadable APP.md (dir moved/removed) — not this pass's job to repair.
      continue
    }
    if (services.length === 0) {
      if (manifestId === app.appId && ownerAppIds.has(app.appId)) {
        await removeOwners(app.appId, async () => {
          // Recheck the manifest under the service lock in case an install
          // changed the declaration while boot cleanup was waiting.
          const current = await readAppRefs(app.dir).catch(() => undefined)
          if (current?.id !== app.appId || deps.appRegistry.getApp(app.appId)?.dir !== app.dir) return false
          const parsed = parseAppServices(current.services)
          return parsed.errors.length === 0 && parsed.services.length === 0
        })
      }
      continue
    }
    apps += 1
    try {
      const result = await ensureServices({ app, dir: app.dir, services, force: true })
      spawned += result.spawned.length
      for (const e of result.errors) errors.push(`${app.appId}:${e.name}: ${e.error}`)
      for (const x of result.exposures ?? []) {
        if (x.state === "error") errors.push(`${app.appId}:${x.name}: tunnel: ${x.error ?? "failed"}`)
      }
    } catch (err) {
      errors.push(`${app.appId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return { apps, spawned, errors }
}
