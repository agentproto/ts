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
  dirMissing?: unknown
}

/** The exact error shown when a required app is not in the daemon registry. */
export function installRequiredMessage(appId: string): string {
  return (
    `app "${appId}" is not installed. Install it from its source checkout with ` +
    `\`agentproto app install <dir>\`, or from the App Store once its catalog ` +
    `entry is published; this command does not auto-install or re-point apps.`
  )
}

/** Follow `app_list`'s cursor to the end (the tool pages at 200 by default). */
export async function listInstalledApps(endpoint: DaemonEndpoint): Promise<InstalledAppRow[]> {
  const rows: InstalledAppRow[] = []
  let cursor: string | undefined
  // A malformed/looping cursor must not hang the CLI; 50 pages is far beyond
  // any real registry.
  for (let page = 0; page < 50; page++) {
    const raw = (await mcpToolCall(endpoint, "app_list", {
      limit: 200,
      ...(cursor ? { cursor } : {}),
    })) as unknown
    if (Array.isArray(raw)) return raw as InstalledAppRow[]
    if (!raw || typeof raw !== "object") return rows
    const obj = raw as { items?: unknown; apps?: unknown; nextCursor?: unknown }
    const items = Array.isArray(obj.items) ? obj.items : Array.isArray(obj.apps) ? obj.apps : undefined
    if (!items) return rows
    rows.push(...(items as InstalledAppRow[]))
    if (typeof obj.nextCursor !== "string" || obj.nextCursor.length === 0) return rows
    cursor = obj.nextCursor
  }
  return rows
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
  if (record.dirMissing === true) {
    throw new Error(
      `app "${appId}" is installed at "${record.dir}", but that directory no longer exists. ` +
        `Reinstall it from its source checkout with \`agentproto app install <dir>\`; ` +
        `this command does not auto-install or re-point apps.`,
    )
  }
  return record.dir
}
