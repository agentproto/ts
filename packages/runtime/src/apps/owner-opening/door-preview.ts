import { isolationInputOf } from "../../http/edge.js"
import { readIsolationSetting } from "../isolated/settings.js"
import { createAppRegistry } from "../registry.js"
import type { DoorState } from "./access-door.js"
import { evaluateOwnerEntry } from "./entry.js"
import { readOwnerOpeningSetting } from "./settings.js"

/** Snapshot of the local app inventory and the entry changes caused by switching door states. */
export function previewTelegramDoor(apps: unknown, before: DoorState, after: DoorState) {
  let installed: ReturnType<typeof createAppRegistry>
  try {
    installed = createAppRegistry({ persist: true })
  } catch {
    // This is a read-only preview. Even a record that throws during state-path
    // normalization must let the operator see that the inventory is unusable.
    return undefined
  }
  if (installed.loadStatus === "unreadable") return undefined
  const setting = readOwnerOpeningSetting(apps)
  const isolation = isolationInputOf(installed, { setting: readIsolationSetting(apps) })
  const inventory = installed.listApps().map(({ appId, dir, access }) => ({ appId, dir, remote: access?.remote }))
  const changes: Array<{ subject: string; appId: string; allowed: boolean }> = []
  const botId = setting.state === "on" ? setting.telegramBotIds[0] : undefined
  if (setting.state === "on" && botId !== undefined) {
    const now = Date.now()
    const sameTime = () => now
    const readIsolation = () => isolation
    for (const subject of setting.telegramIds) {
      const identity = { telegramUserId: subject, botId }
      for (const { appId } of inventory) {
        const was = evaluateOwnerEntry({ setting, door: before }, identity, appId, installed, readIsolation, sameTime).ok
        const allowed = evaluateOwnerEntry({ setting, door: after }, identity, appId, installed, readIsolation, sameTime).ok
        if (allowed !== was) changes.push({ subject, appId, allowed })
      }
    }
  }
  return { inventory, changes }
}
