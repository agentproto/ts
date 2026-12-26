import { existsSync } from "node:fs"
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

/** What an existing folder that no installed app occupies is, for a package about to be swapped into it. */
export type LeftoverFolder =
  /** Its APP.md names the same app (what an uninstall leaves), and no existing data folder of the app lies inside it. */
  | { kind: "ours" }
  /** Its APP.md is missing, unreadable, or names another app. */
  | { kind: "foreign"; folder: string }
  /** It is the app's, but the app's existing data folder lies inside it. */
  | { kind: "data-inside"; folder: string; data: string }

/**
 * Classify a folder that exists and that no installed app occupies. Nothing is read beyond its APP.md and nothing is
 * written. `appDir` is where the app's APP.md lies in it (the folder, or a subdirectory); `dataDir` is the data
 * folder the app would use, when known.
 */
export async function inspectLeftoverFolder(input: {
  folder: string
  appDir: string
  appId: string
  dataDir: string | undefined
  readIdentity: (dir: string) => Promise<{ id: string } | undefined>
}): Promise<LeftoverFolder> {
  const folder = resolve(input.folder)
  const found = await input.readIdentity(input.appDir)
  if (found === undefined || found.id !== input.appId) return { kind: "foreign", folder }
  const data = input.dataDir === undefined ? undefined : resolve(input.dataDir)
  if (data !== undefined && existsSync(data) && (data === folder || data.startsWith(folder + sep))) return { kind: "data-inside", folder, data }
  return { kind: "ours" }
}
