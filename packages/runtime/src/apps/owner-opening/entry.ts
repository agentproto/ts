import { isSameApp, resolveInstalledAppId } from "@agentproto/apps"

import { isolatedTargetOf, type IsolationInput } from "../../http/edge.js"
import { judgeDoor, type DoorAudit, type DoorState } from "./access-door.js"
import type { OwnerOpeningSetting } from "./settings.js"

/** Why an entry is refused, for an account whose proof has already been checked. */
export type AccessRefusal = "switch_off" | "not_listed" | "app_unknown" | "app_closed" | "remote_denied" | "app_isolated" | "bot_not_listed" | "access_refused" | "access_unavailable"

export interface OwnerOpeningRegistry {
  getApp(appId: string): { access?: { remote?: boolean }; ui?: { linkRoute?: unknown } } | undefined
}

/** How far an entry check goes: the screen only, the page tools too (`true`), or the page tools of an app the page manages (`"manage"`). Managing an app asks the
 *  records about it and nothing else: the owner's closed list, `access.remote` and isolation decide what is OPENED to a messaging client, not what the
 *  App Store page installs, updates or removes. */
export type ToolCheck = boolean | "manage"

/** What the records allow once inside: every page tool of the owner, or the screen only. */
export type ToolAccess = "owner" | "screen"

export type Verdict =
  | { ok: true; appId: string; access?: DoorAudit; toolAccess?: ToolAccess }
  | { ok: false; refusal: AccessRefusal; access?: DoorAudit; message?: string; /** Set by the service when the host's link policy refused. */ linkPolicyRefusal?: "on" | "invalid" }

/** The entry checks used at opening, at withdrawal, and in the local preview. */
export function evaluateOwnerEntry(
  { setting, door }: { setting: OwnerOpeningSetting; door: DoorState },
  { telegramUserId, botId }: { telegramUserId: string; botId: string },
  appIdIn: string,
  registry: OwnerOpeningRegistry,
  isolation: (() => IsolationInput | undefined) | undefined,
  now: () => number,
  checkTools: ToolCheck = false,
): Verdict {
  if (setting.state !== "on" || setting.telegramIds.length === 0 || setting.telegramBotIds.length === 0) return { ok: false, refusal: "switch_off" }
  if (!setting.telegramIds.includes(telegramUserId)) return { ok: false, refusal: "not_listed" }
  // The account says who it is, the bot does not: any listed one serves. But what was opened through a bot closes with it.
  if (!botId || !setting.telegramBotIds.includes(botId)) return { ok: false, refusal: "bot_not_listed" }
  // Records or switch unusable: the same answer whether the app is installed, closed or unknown.
  if (door.switch === "invalid" || (door.switch === "registry" && door.registry.state !== "ok")) {
    const refused = judgeDoor(door, { subject: telegramUserId, appId: appIdIn, closedApps: [], remoteDenied: false, isolated: false, now: now() })
    if (!refused.ok) return { ok: false, refusal: refused.refusal, access: refused.audit, ...(refused.message ? { message: refused.message } : {}) }
  }
  const appId = resolveInstalledAppId(registry, appIdIn)
  const app = appId === undefined ? undefined : registry.getApp(appId)
  if (appId === undefined || app === undefined) {
    // Managing an app that is not installed yet (an install): the records can still deny it by name; with no deny it stays installable.
    if (checkTools === "manage" && door.switch === "registry") {
      const denied = judgeDoor(door, { subject: telegramUserId, appId: appIdIn, closedApps: [], remoteDenied: false, isolated: false, now: now() }, true, true)
      if (!denied.ok) return { ok: false, refusal: denied.refusal, ...(denied.audit ? { access: denied.audit } : {}), ...(denied.message ? { message: denied.message } : {}) }
      return { ok: true, appId: appIdIn, ...(denied.audit ? { access: denied.audit } : {}), ...(denied.toolAccess ? { toolAccess: denied.toolAccess } : {}) }
    }
    return { ok: false, refusal: "app_unknown" }
  }
  // An isolated app is served on this machine only; a setting that cannot be read closes every app.
  const managing = checkTools === "manage"
  const isolated = !managing && isolatedTargetOf(isolation?.(), appId) !== undefined
  const remoteDenied = !managing && app.access?.remote === false
  // The registry is one more condition, never a replacement: an account must pass the checks of this function AND be allowed by its records.
  // It is asked before the closed checks below so that the audit line of those also says what it answered.
  const allowed = judgeDoor(door, { subject: telegramUserId, appId, closedApps: managing ? [] : setting.closedApps, remoteDenied, isolated, now: now() }, checkTools !== false)
  const access = allowed.audit ? { access: allowed.audit } : {}
  if (!managing && setting.closedApps.some(closed => isSameApp(closed, appId))) return { ok: false, refusal: "app_closed", ...access }
  if (remoteDenied) return { ok: false, refusal: "remote_denied", ...access }
  if (isolated) return { ok: false, refusal: "app_isolated", ...access }
  // Anything but a plain yes refuses.
  if (allowed.ok !== true) return { ok: false, refusal: allowed.refusal, ...access, ...(allowed.message ? { message: allowed.message } : {}) }
  return { ok: true, appId, ...access, ...(allowed.toolAccess ? { toolAccess: allowed.toolAccess } : {}) }
}
