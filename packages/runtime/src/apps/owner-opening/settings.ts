/**
 * The operator's setting `apps.ownerOpening` (AIP-53, "Owner opening from a messaging client"): who may open an installed app's screen from a
 * messaging client, and from which bot. Hand-edited, never written by an agent tool (`config_set` refuses it), and kept apart from
 * `approvals.humanTelegramIds`: being allowed to answer approvals does not let anyone read every app.
 *
 * Read strictly and LIVE, at every check (not once at boot), so that removing an id or switching it off acts at once. A value that is
 * absent is "off"; one that cannot be read or is wrong is "invalid", and the callers close on it: it never reads as a wider setting.
 */

export interface LauncherSetting {
  appId: string
  origin: string
  credentialFile: string
  allowedApps: readonly string[]
}

/** The owner's explicit agreement for the imported tools of one app: the import alias, and the exact tool names the owner's key may call there. */
export interface ImportedOpenGrant {
  alias: string
  tools: readonly string[]
}

export interface OwnerOpeningOn {
  state: "on"
  telegramIds: readonly string[]
  telegramBotIds: readonly string[]
  closedApps: readonly string[]
  launcher?: LauncherSetting
  /** `apps.ownerOpening.importedOpen`: by app id. Absent app = every imported tool of that app stays closed. */
  importedOpen?: ReadonlyMap<string, ImportedOpenGrant>
  /** `apps.ownerOpening.buttonEpoch`, default 0: raising it withdraws every button value made before (`button-value.ts`). */
  buttonEpoch?: number
}

export type OwnerOpeningSetting = OwnerOpeningOn | { state: "off" } | { state: "invalid"; reason: string }

const ACCOUNT_ID_RE = /^\d{1,20}$/
const APP_ID_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const KNOWN_KEYS = new Set(["enabled", "telegramIds", "telegramBotIds", "closedApps", "launcher", "importedOpen", "buttonEpoch"])
/** Longest list read. A larger one is wrong, not clipped. */
const MAX_ENTRIES = 256

function list(raw: unknown, name: string, ok: (s: string) => boolean): readonly string[] | string {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > MAX_ENTRIES) return `\`apps.ownerOpening.${name}\` must be a list of at most ${MAX_ENTRIES} entries`
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string" || !ok(item)) return `\`apps.ownerOpening.${name}\` holds an entry that is not valid`
    if (!out.includes(item)) out.push(item)
  }
  return out
}

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** An exact tool name: no `*`, no `/`, no `:`, no space. A pattern or a prefix cannot be written. */
const TOOL_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/
const MAX_IMPORTED_APPS = 64
const MAX_IMPORTED_TOOLS = 64

/** Reads `apps.ownerOpening.importedOpen`; a string is the reason it is not valid. A wrong form is refused whole, never narrowed. */
function importedOpenSetting(raw: unknown): ReadonlyMap<string, ImportedOpenGrant> | string {
  const out = new Map<string, ImportedOpenGrant>()
  if (raw === undefined) return out
  const where = "`apps.ownerOpening.importedOpen`"
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return `${where} must be an object keyed by app id`
  const entries = Object.entries(raw as Record<string, unknown>)
  if (entries.length > MAX_IMPORTED_APPS) return `${where} has more than ${MAX_IMPORTED_APPS} apps`
  for (const [appId, value] of entries) {
    const label = `${where}["${appId.slice(0, 60)}"]`
    if (!APP_ID_RE.test(appId)) return `${where} has a key that is not an app id`
    if (value === null || typeof value !== "object" || Array.isArray(value)) return `${label} must be an object with \`alias\` and \`tools\``
    const { alias, tools, ...extra } = value as Record<string, unknown>
    const unknown = Object.keys(extra)[0]
    if (unknown !== undefined) return `${label} has an unknown field "${unknown.slice(0, 40)}" (only \`alias\` and \`tools\`)`
    if (typeof alias !== "string" || !ALIAS_RE.test(alias)) return `${label}.alias must be an import alias (letters, digits, \`.\`, \`_\`, \`-\`)`
    if (!Array.isArray(tools) || tools.length === 0 || tools.length > MAX_IMPORTED_TOOLS) return `${label}.tools must be a list of 1 to ${MAX_IMPORTED_TOOLS} exact tool names`
    const names: string[] = []
    for (const t of tools) {
      if (typeof t !== "string" || !TOOL_NAME_RE.test(t)) return `${label}.tools holds "${String(t).slice(0, 40)}", which is not an exact tool name (no wildcard, prefix, slash or alias)`
      if (!names.includes(t)) names.push(t)
    }
    out.set(appId, { alias, tools: names })
  }
  return out
}

function launcherSetting(raw: unknown): LauncherSetting | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const { appId, origin, credentialFile, allowedApps: ids, ...extra } = raw as Record<string, unknown>
  if (Object.keys(extra).length || typeof appId !== "string" || !APP_ID_RE.test(appId) ||
      typeof origin !== "string" || typeof credentialFile !== "string" || !credentialFile.startsWith("/")) return undefined
  try {
    const url = new URL(origin)
    if (url.protocol !== "https:" || url.origin !== origin) return undefined
  } catch {
    return undefined
  }
  const allowedApps = list(ids, "launcher.allowedApps", id => APP_ID_RE.test(id))
  if (typeof allowedApps === "string" || !allowedApps.length) return undefined
  return { appId, origin, credentialFile, allowedApps }
}

/** Reads the setting from the `apps` section of the configuration (anything: it is checked here). */
export function readOwnerOpeningSetting(apps: unknown): OwnerOpeningSetting {
  if (apps === undefined || apps === null) return { state: "off" }
  if (typeof apps !== "object" || Array.isArray(apps)) return { state: "invalid", reason: "`apps` is not an object" }
  const raw = (apps as Record<string, unknown>).ownerOpening
  if (raw === undefined) return { state: "off" }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { state: "invalid", reason: "`apps.ownerOpening` must be an object" }
  const o = raw as Record<string, unknown>
  for (const key of Object.keys(o)) if (!KNOWN_KEYS.has(key)) return { state: "invalid", reason: `\`apps.ownerOpening\` has an unknown field "${key.slice(0, 40)}"` }
  if (o.enabled !== undefined && typeof o.enabled !== "boolean") return { state: "invalid", reason: "`apps.ownerOpening.enabled` must be true or false" }
  const telegramIds = list(o.telegramIds, "telegramIds", s => ACCOUNT_ID_RE.test(s))
  if (typeof telegramIds === "string") return { state: "invalid", reason: telegramIds }
  const telegramBotIds = list(o.telegramBotIds, "telegramBotIds", s => ACCOUNT_ID_RE.test(s))
  if (typeof telegramBotIds === "string") return { state: "invalid", reason: telegramBotIds }
  const closedApps = list(o.closedApps, "closedApps", s => APP_ID_RE.test(s))
  if (typeof closedApps === "string") return { state: "invalid", reason: closedApps }
  const importedOpen = importedOpenSetting(o.importedOpen)
  if (typeof importedOpen === "string") return { state: "invalid", reason: importedOpen }
  const buttonEpoch = o.buttonEpoch ?? 0
  if (typeof buttonEpoch !== "number" || !Number.isSafeInteger(buttonEpoch) || buttonEpoch < 0) return { state: "invalid", reason: "`apps.ownerOpening.buttonEpoch` must be a whole number, 0 or more" }
  // Off by default, and with no account or no bot to check against there is nothing to open for.
  if (o.enabled !== true) return { state: "off" }
  const launcher = launcherSetting(o.launcher)
  if (o.launcher !== undefined && !launcher) return { state: "invalid", reason: "invalid apps.ownerOpening.launcher" }
  return { state: "on", telegramIds, telegramBotIds, closedApps, ...(buttonEpoch ? { buttonEpoch } : {}), ...(importedOpen.size ? { importedOpen } : {}), ...(launcher ? { launcher } : {}) }
}

/** Reads the setting afresh. Anything that fails to read is "invalid". */
export type OwnerOpeningReader = () => Promise<OwnerOpeningSetting>

export const readOwnerOpeningFromConfig: OwnerOpeningReader = async () => {
  try {
    const { loadConfigStrict } = await import("../../config/config-strict.js")
    return readOwnerOpeningSetting((await loadConfigStrict()).apps)
  } catch {
    return { state: "invalid", reason: "the configuration cannot be read" }
  }
}
