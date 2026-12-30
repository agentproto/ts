/**
 * `agentproto app install <dir>` with no daemon up. Runs the daemon's own
 * `performInstall` against a registry persisted at the same `apps.json`, so
 * the record written is the full one `app_install {dir}` writes — never a
 * bare `{appId, dir, dataDir}` that a later daemon would choke on.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { join } from "node:path"
import { createAppRegistry, type InstalledApp } from "./registry.js"
import { performInstall } from "./tools.js"
import { setAppDataPlan, configuredAppStateRoot } from "./data-plan.js"
import { loadConfig } from "../config/config.js"
import type { LinkRouteNote } from "./install/owner-opens.js"

export const defaultAppsJsonPath = (): string => join(agentprotoHome(), "apps.json")

export async function installAppDirOffline(
  dir: string,
  opts?: { dataDir?: string; persistPath?: string; repoint?: boolean; /** The release of the program that installs, for an app that declares a minimum. */ hostRelease?: string },
): Promise<({ ok: true; record: InstalledApp } & LinkRouteNote) | { ok: false; error: string }> {
  // Same config the daemon boots with, so an offline install resolves the
  // data plan exactly as `app_install {dir}` would: `apps.dataRoot` /
  // `apps.dataDirs` / `apps.stateRoot` must hold with no daemon running.
  // An unreadable config falls back to the env var / default root — the
  // install must not fail because of a config problem it can ignore.
  const apps = await loadConfig()
    .then(config => config.apps)
    .catch(() => undefined)
  setAppDataPlan(apps)
  const stateRoot = configuredAppStateRoot()
  const registry = createAppRegistry({
    persist: true,
    persistPath: opts?.persistPath ?? defaultAppsJsonPath(),
    ...(stateRoot !== undefined ? { stateRoot } : {}),
    ...(opts?.hostRelease !== undefined ? { hostRelease: opts.hostRelease } : {}),
  })
  return performInstall(dir, registry, async () => [], undefined, {
    skipDaemonChecks: true,
    ...(opts?.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
    ...(opts?.repoint === true ? { allowWorktreeRepoint: true } : {}),
  })
}
