/**
 * The Telegram door on the access registry: whether the access records have a say on who enters through the owner opening, and what they say.
 *
 * The switch is `access.doors.telegram` in `config.json`, read at every check, like the rest of the opening:
 *   - absent: the registry is not read and nothing here refuses anything;
 *   - "registry": `decide()` must allow the identity to open the app, on top of the opening's own checks; a registry that is missing or
 *     not valid refuses everything;
 *   - anything else, or a `config.json` that cannot be read: everything is refused.
 *
 * What the host's settings close (`closedApps`, `access.remote: false`, isolation) is also handed to `decide()` as denies, derived at each
 * decision and never written to the registry.
 */

import { decide, isAllowedDecision } from "../../access/decide.js"
import type { Binding } from "../../access/format.js"
import { resolveIdentity } from "../../access/identity.js"
import { readAccessRegistry, type RegistryRead } from "../../access/read.js"
import { encodeResource } from "../../access/resource-path.js"
import { hasDuplicateKey } from "../../access/json-keys.js"
import { loadConfigStrictWithRaw } from "../../config/config-strict.js"
import { TELEGRAM_PROVIDER } from "../../messaging/telegram-channel-adapter.js"

/** What a person needs on an app to enter it from a channel. */
export const OPEN_APP_PERMISSION = "app.screen.open"
/** Covered by the built-in owner role's wildcard. Screen-only bindings do not grant it. */
export const USE_APP_TOOLS_PERMISSION = "app.tools.use"

export const SWITCH_INVALID_MESSAGE =
  "The access setting cannot be used. All access is refused until it is repaired on the machine that runs the host."

export type DoorSwitch = "absent" | "registry" | "invalid"

/** `raw` when it is an object holding nothing but `key`; `undefined` otherwise. */
function section(raw: unknown, key: string): Record<string, unknown> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined
  return Object.keys(raw).every(k => k === key) ? (raw as Record<string, unknown>) : undefined
}

/** The switch held by the `access` section of the configuration. A misspelt key is refused, never read as absent. */
export function telegramDoorSwitch(access: unknown): DoorSwitch {
  if (access === undefined) return "absent"
  const outer = section(access, "doors")
  if (outer === undefined) return "invalid"
  if (outer.doors === undefined) return "absent"
  const doors = section(outer.doors, "telegram")
  if (doors === undefined) return "invalid"
  if (doors.telegram === undefined) return "absent"
  return doors.telegram === "registry" ? "registry" : "invalid"
}

/** The switch of one strict read of the file. With an `access` section, a key written twice anywhere in the file is refused: the last one would win without a word. */
export function doorSwitchOfFile({ config, raw }: Awaited<ReturnType<typeof loadConfigStrictWithRaw>>): DoorSwitch {
  if (config.access !== undefined && raw !== null && hasDuplicateKey(raw, config)) return "invalid"
  return telegramDoorSwitch(config.access)
}

/** Read strictly: a `config.json` that cannot be read is not one without a switch. */
export async function readTelegramDoorSwitch(): Promise<DoorSwitch> {
  try {
    return doorSwitchOfFile(await loadConfigStrictWithRaw(undefined, { allowDuplicateKeys: true }))
  } catch {
    return "invalid"
  }
}

export type DoorState = { switch: "absent" } | { switch: "invalid" } | { switch: "registry"; registry: RegistryRead }

export interface DoorReaders {
  readSwitch?: () => Promise<DoorSwitch>
  readRegistry?: () => Promise<RegistryRead>
}

/** Both reads of one check. Never throws: a reader that fails closes the door. */
export async function readDoorState(readers: DoorReaders = {}): Promise<DoorState> {
  try {
    const value = await (readers.readSwitch ?? readTelegramDoorSwitch)()
    if (value === "absent") return { switch: "absent" }
    if (value !== "registry") return { switch: "invalid" }
    return { switch: "registry", registry: await (readers.readRegistry ?? readAccessRegistry)() }
  } catch {
    return { switch: "invalid" }
  }
}

/** What the audit line of a judged entry says: ids and fixed words only. */
export interface DoorAudit {
  identity: string
  personId?: string
  decision: string
  bindingId?: string
}

export type DoorVerdict =
  /** No `audit`: the door is not switched on. */
  | { ok: true; audit?: DoorAudit; toolAccess?: "owner" | "screen" }
  /** `message`: a fixed sentence for a proved owner, set when the records or the switch cannot be used. */
  | { ok: false; refusal: "access_refused" | "access_unavailable"; audit: DoorAudit; message?: string }

export interface DoorQuestion {
  /** The account, as the channel adapter proved it. */
  subject: string
  /** The id of the app installed and served, never the one an address names: an allow covers only the id it names. */
  appId: string
  /** What the host's settings close, for the denies derived from them. */
  closedApps: readonly string[]
  remoteDenied: boolean
  isolated: boolean
  now: number
}

/** The deny a host setting stands for: every entry but the machine's own, on that app. Throws on an id that is no resource. */
function derivedDeny(id: string, appId: string, now: number): Binding {
  return {
    id,
    who: "public://all",
    role: "role://owner",
    on: encodeResource({ kind: "app", app: appId }),
    effect: "deny",
    when: { channel: { not: ["machine"] } },
    given_by: "system",
    given_at: new Date(now).toISOString(),
    origin: "default",
  }
}

/** The denies of the host's settings, or the setting that cannot be turned into one. */
function derivedDenies(question: DoorQuestion): { denies: Binding[] } | { malformed: string } {
  const sources = [
    ...question.closedApps.map((app, n) => ({ id: `derived-closed-app-${n}`, app, setting: "closedApps" })),
    ...(question.remoteDenied ? [{ id: "derived-remote-off", app: question.appId, setting: "access.remote" }] : []),
    ...(question.isolated ? [{ id: "derived-isolated", app: question.appId, setting: "isolation" }] : []),
  ]
  const denies: Binding[] = []
  for (const source of sources) {
    try {
      denies.push(derivedDeny(source.id, source.app, question.now))
    } catch {
      return { malformed: source.setting }
    }
  }
  return { denies }
}

/**
 * `denyOnly`: the question is about an app that is not installed yet, which no binding can have named. Only an explicit deny (of opening the app or of
 * using its tools) refuses; the absence of a grant does not.
 */
export function judgeDoor(state: DoorState, question: DoorQuestion, checkTools = false, denyOnly = false): DoorVerdict {
  if (state.switch === "absent") return { ok: true }
  const identity = { provider: TELEGRAM_PROVIDER, subject: question.subject }
  const who = `${identity.provider}:${identity.subject}`
  if (state.switch === "invalid") {
    return { ok: false, refusal: "access_unavailable", audit: { identity: who, decision: "switch-invalid" }, message: SWITCH_INVALID_MESSAGE }
  }
  const { registry } = state
  if (registry.state !== "ok") {
    return { ok: false, refusal: "access_unavailable", audit: { identity: who, decision: `registry-${registry.state}` }, message: registry.message }
  }
  const resolved = resolveIdentity(registry.registry, identity)
  const personId = resolved.person?.id
  // The page tools are for a person who is alive in the registry: an active person with an active identity. A suspended or unlinked identity still
  // carries the public principals, which is enough to open the page and nothing more.
  const alive = resolved.person !== undefined && resolved.person.state !== "disabled" && resolved.record?.state === "active"
  const audit = (decision: string, bindingId?: string): DoorAudit => ({
    identity: who,
    ...(personId === undefined ? {} : { personId }),
    decision,
    ...(bindingId === undefined ? {} : { bindingId }),
  })
  const refused = (decision: string, bindingId?: string): DoorVerdict => ({ ok: false, refusal: "access_refused", audit: audit(decision, bindingId) })

  let resource: string
  try {
    resource = encodeResource({ kind: "app", app: question.appId })
  } catch {
    return refused("app-id-is-not-a-resource")
  }
  const derived = derivedDenies(question)
  if ("malformed" in derived) return refused(`derived-deny-malformed:${derived.malformed}:everyone-is-refused`)

  const ask = (permission: string) => {
    const act = { identity, permission, resource }
    const decision = decide({ ...act, registry, context: { now: new Date(question.now) }, agent: null, extraDenies: derived.denies })
    return { decision, allowed: isAllowedDecision(decision, act) }
  }
  if (denyOnly) {
    const denial = [ask(OPEN_APP_PERMISSION), ask(USE_APP_TOOLS_PERMISSION)].find(answer => /^(?:denied|person-disabled)/.test(answer.decision.reason))
    if (denial) return refused(denial.decision.reason, denial.decision.bindingId)
    return { ok: true, audit: audit("not-denied"), toolAccess: alive ? "owner" : "screen" }
  }
  const { decision, allowed } = ask(OPEN_APP_PERMISSION)
  const { reason, bindingId } = decision
  if (!allowed) return refused(reason, bindingId)
  const toolAccess = checkTools ? (alive && ask(USE_APP_TOOLS_PERMISSION).allowed ? "owner" : "screen") : undefined
  return { ok: true, audit: audit(reason, bindingId), ...(toolAccess ? { toolAccess } : {}) }
}
