import { isSameApp } from "@agentproto/apps"

import type { RegistryRead } from "../../access/read.js"
import { isolatedTargetOf, isolationInputOf } from "../../http/edge.js"
import { readIsolationSetting } from "../isolated/settings.js"
import { createAppRegistry } from "../registry.js"
import { judgeDoor } from "./access-door.js"
import type { OwnerOpeningOn } from "./settings.js"

/** Snapshot of entry differences from the registry gate, using the installed
 * apps on disk and the owner-opening and isolation settings in config.json. */
export function previewTelegramDoor(
  apps: unknown,
  opening: OwnerOpeningOn,
  registry: RegistryRead,
): ReadonlyMap<string, readonly string[]> | undefined {
  const installed = createAppRegistry({ persist: true })
  if (installed.loadStatus === "unreadable") return undefined
  const isolation = isolationInputOf(installed, { setting: readIsolationSetting(apps) })
  const candidates = installed.listApps().filter(app =>
    app.access?.remote !== false &&
    isolatedTargetOf(isolation, app.appId) === undefined &&
    !opening.closedApps.some(closed => isSameApp(closed, app.appId)),
  )
  const now = Date.now()
  const refused = new Map<string, readonly string[]>()
  for (const subject of opening.telegramIds) {
    const appIds = candidates.filter(app => !judgeDoor({ switch: "registry", registry }, {
      subject,
      appId: app.appId,
      closedApps: opening.closedApps,
      remoteDenied: false,
      isolated: false,
      now,
    }).ok).map(app => app.appId)
    if (appIds.length) refused.set(subject, appIds)
  }
  return refused
}
