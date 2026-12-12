/**
 * Renamed official apps: old app id -> canonical (new) app id.
 *
 * A rename keeps the old id accepted for a transition: a daemon that still has
 * the app installed under the old id keeps serving it at both
 * `/apps/<old>/ui` and `/apps/<new>/ui`, and a link token minted for either id
 * opens the other. The table is the one place that says which ids are the same
 * app; nothing here widens beyond the ids it lists.
 *
 * It lives in `@agentproto/apps` (a leaf the runtime, the CLI and the VS Code
 * extension all already depend on) and is re-exported by `@agentproto/runtime`.
 */

export const RENAMED_APPS: Readonly<Record<string, string>> = Object.freeze({
  "@agentik/session-chat": "@agentproto/session-chat",
})

/** The canonical id of `appId`: the new id when `appId` is a renamed app's old
 *  id, else `appId` unchanged. */
export function canonicalAppId(appId: string): string {
  return Object.prototype.hasOwnProperty.call(RENAMED_APPS, appId) ? RENAMED_APPS[appId]! : appId
}

/** Every id that names the same app as `appId`: the canonical id first, then
 *  the old ids that were renamed to it. A plain id yields `[appId]`. */
export function appIdAliases(appId: string): string[] {
  const canonical = canonicalAppId(appId)
  const olds = Object.keys(RENAMED_APPS).filter(old => RENAMED_APPS[old] === canonical)
  return [canonical, ...olds]
}

/** Whether two ids name the same app (equal, or one renamed to the other). */
export function isSameApp(a: string, b: string): boolean {
  return a === b || canonicalAppId(a) === canonicalAppId(b)
}

/** The id `appId` is installed under: `appId` itself when installed, else the
 *  first of its aliases that is. `undefined` when none is. */
export function resolveInstalledAppId(
  registry: { getApp(appId: string): unknown },
  appId: string,
): string | undefined {
  if (registry.getApp(appId) !== undefined) return appId
  return appIdAliases(appId).find(id => id !== appId && registry.getApp(id) !== undefined)
}
