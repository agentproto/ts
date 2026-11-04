/**
 * Resolve a first-party app's installed directory from the daemon's registry.
 *
 * The app source no longer ships inside `@agentproto/apps`, so `maintain` and
 * `steward` must not `require.resolve("@agentproto/apps/package.json")` and
 * join a bundled folder. They ask the daemon for its installed records and
 * read the canonical `dir` the record already carries. An absent app is an
 * accurate install-required error: nothing is auto-installed, re-pointed or
 * silently replaced by a bundled copy.
 */
import { mcpToolCall } from "./workflow.js"
import type { DaemonEndpoint } from "./_daemon-helpers.js"

export interface InstalledAppRow {
  appId?: unknown
  dir?: unknown
}

/** The exact error shown when a required app is not in the daemon registry. */
export function installRequiredMessage(appId: string): string {
  return (
    `app "${appId}" is not installed. Install it from the App Store or run ` +
    `\`agentproto app install <dir>\` once for its source checkout; this command ` +
    `does not auto-install or re-point apps.`
  )
}

/** Read installed app rows, tolerating a bare array or a paged envelope. */
export async function listInstalledApps(endpoint: DaemonEndpoint): Promise<InstalledAppRow[]> {
  const raw = (await mcpToolCall(endpoint, "app_list", { limit: 200 })) as unknown
  if (Array.isArray(raw)) return raw as InstalledAppRow[]
  if (raw && typeof raw === "object") {
    const obj = raw as { items?: unknown; apps?: unknown }
    if (Array.isArray(obj.items)) return obj.items as InstalledAppRow[]
    if (Array.isArray(obj.apps)) return obj.apps as InstalledAppRow[]
  }
  return []
}

/** The installed directory for `appId`, or an install-required error. */
export async function resolveInstalledAppDir(
  endpoint: DaemonEndpoint,
  appId: string,
): Promise<string> {
  const apps = await listInstalledApps(endpoint)
  const record = apps.find(row => row.appId === appId)
  if (!record || typeof record.dir !== "string" || record.dir.length === 0) {
    throw new Error(installRequiredMessage(appId))
  }
  return record.dir
}
