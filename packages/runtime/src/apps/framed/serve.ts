/** Whether one app screen request is framed (`apps.framed`, `settings.ts`). */

import { resolveInstalledAppId } from "@agentproto/apps"
import type { AppRegistry } from "../registry.js"
import type { FramedSetting } from "./settings.js"

export type FramedMode = "off" | "framed" | "invalid"

/** `appId` is the installed id the route already resolved; a listed id may be an old name of it. */
export function framedModeOf(setting: FramedSetting | undefined, registry: Pick<AppRegistry, "getApp">, appId: string): FramedMode {
  if (!setting) return "off"
  if (setting.state === "invalid") return "invalid"
  const app = registry.getApp(appId)
  const installed = app?.appId ?? appId
  return setting.ids.some((id) => (resolveInstalledAppId(registry, id) ?? id) === installed) ? "framed" : "off"
}

/** What `daemon_health` says of the setting: the mode each listed id really gets. */
export interface FramedReport {
  setting: "ok" | "invalid"
  reason?: string
  /** Installed apps whose screen is framed. */
  framed: readonly string[]
  /** Listed ids that name no installed app with a screen. */
  notFramed: readonly string[]
  /** Listed apps that are also in `apps.isolated`, whose mode they keep. */
  isolated: readonly string[]
}

export function framedReport(setting: FramedSetting, registry: Pick<AppRegistry, "getApp">, isolatedIds: readonly string[]): FramedReport {
  if (setting.state === "invalid") return { setting: "invalid", reason: setting.reason, framed: [], notFramed: [], isolated: [] }
  const installed = (id: string): string => resolveInstalledAppId(registry, id) ?? id
  const own = new Set(isolatedIds.map(installed))
  const report = { setting: "ok" as const, framed: [] as string[], notFramed: [] as string[], isolated: [] as string[] }
  for (const id of setting.ids) {
    if (!registry.getApp(installed(id))?.ui) report.notFramed.push(id)
    else if (own.has(installed(id))) report.isolated.push(id)
    else report.framed.push(id)
  }
  return report
}
