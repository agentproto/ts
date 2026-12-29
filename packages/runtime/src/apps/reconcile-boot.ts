import { parseAppServices, removeAppServiceOwners, type AppService } from "./services.js"
import { buildAppServiceEnsurer, createServiceOwnerKiller, readAppRefs, type AppServiceEnsurerDeps } from "./tools.js"

/** Result of the boot-time app-service re-ensure (`reensureInstalledAppServicesOnBoot`). */
export interface AppServiceBootReensureResult {
  /** Installed apps that declared a non-empty `services:` block. */
  apps: number
  /** Owners freshly spawned across those apps. */
  spawned: number
  /** Per-service failures, `"<appId>:<name>: <error>"` — surfaced, never thrown. */
  errors: string[]
}

/**
 * Boot re-ensure of app-service owners (Orchestrator phase 1b item 2).
 * `app_install`'s `ensureServices` runs only on the install path, so a service
 * whose owner died with the previous daemon stays down until the next
 * reinstall. This force-replaces every recorded owner for every installed app
 * that declares `services:` (see `reensureAppServiceOwners` for why force, not
 * an `isOwnerAlive` check). Best-effort: a per-app failure is collected, never
 * thrown. The daemon boot path (serve.ts) calls this AFTER the session resume
 * passes, so it never races them for an owner session id.
 *
 * Deliberately NOT bucket-scoped, unlike the three sibling boot passes it
 * runs after (`reattachSandboxSessionsOnBoot` / `resumeSessionsOnBoot` /
 * `continueInterruptedOnBoot`, each threading an `isServed` predicate so a
 * daemon never touches another bucket's sessions): `deps.appRegistry` (the
 * installed-app registry, `~/.agentproto/apps.json`) and the app-service
 * store (`~/.agentproto/app-services.json`) carry no workspace/bucket field
 * to filter on — `InstalledApp` never has, and `ensureServices` already
 * iterates every installed app unfiltered on the pre-existing `app_install`
 * path this re-ensure mirrors. Apps and their declared services are
 * machine-global, single-daemon-owned state; running two daemons for
 * different buckets of the SAME machine against the same shared apps.json
 * would double-own a service's owner regardless of this pass.
 */
export async function reensureInstalledAppServicesOnBoot(
  deps: AppServiceEnsurerDeps,
): Promise<AppServiceBootReensureResult> {
  const ensureServices = buildAppServiceEnsurer(deps)
  let apps = 0
  let spawned = 0
  const errors: string[] = []
  const ownerAppIds = new Set(deps.serviceStore.list().map(owner => owner.appId))
  if (deps.appRegistry.loadStatus === "parsed") {
    const killOwner = createServiceOwnerKiller(deps.registry, deps.killServiceOwner)
    for (const appId of ownerAppIds) {
      const isUninstalled = () => !deps.appRegistry.hasAppRecord(appId)
      if (!isUninstalled()) continue
      try {
        const removed = await removeAppServiceOwners({
          appId,
          store: deps.serviceStore,
          killOwner,
          shouldRemove: isUninstalled,
          ...(deps.exposer !== undefined ? { exposer: deps.exposer } : {}),
        })
        if (removed.length > 0) console.warn(`[app-services] removed owners of uninstalled app "${appId}": ${removed.join(", ")}`)
      } catch (err) {
        errors.push(`${appId}: owner cleanup: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  } else if (ownerAppIds.size > 0) {
    console.warn(`[app-services] skipped uninstalled-app owner cleanup: app registry is ${deps.appRegistry.loadStatus}`)
  }

  for (const app of deps.appRegistry.listApps()) {
    let services: readonly AppService[]
    try {
      const parsed = parseAppServices((await readAppRefs(app.dir)).services)
      if (parsed.errors.length > 0) {
        for (const error of parsed.errors) errors.push(`${app.appId}: ${error}`)
        continue
      }
      services = parsed.services
    } catch {
      // Unreadable APP.md (dir moved/removed) — not this pass's job to repair.
      continue
    }
    if (services.length === 0) continue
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
