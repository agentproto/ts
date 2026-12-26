import { resolve, sep } from "node:path"
import type { InstalledApp } from "../registry.js"

/**
 * The installed app, other than `appId`, whose folder is `folder` or lies inside it: installing a package into
 * `folder` would replace that app's code. Undefined when no other app is there.
 */
export function appHoldingFolder(apps: readonly Pick<InstalledApp, "appId" | "dir">[], folder: string, appId: string): Pick<InstalledApp, "appId" | "dir"> | undefined {
  const target = resolve(folder)
  return apps.find(a => a.appId !== appId && (resolve(a.dir) === target || resolve(a.dir).startsWith(target + sep)))
}
