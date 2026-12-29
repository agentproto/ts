/**
 * The operator's setting `accounts.phoneConnect`: which Telegram account (and from which bot) may open the phone connection page and
 * act on it. It is its own key, apart from `apps.ownerOpening` (which opens app screens and stays closed to accounts, see
 * `apps/owner-opening/closed-set.ts`) and from `approvals.humanTelegramIds`.
 *
 * Closed by default: absent, `enabled` not `true`, or an empty list of accounts or bots opens nothing. A value that is wrong reads as
 * "invalid" and the callers close on it; it never reads as a wider setting.
 *
 * Who writes it: the local administration command (`agentproto auth phone-connect allow|revoke|status`) and a host that is itself
 * authorized (it calls `allowPhoneConnect` / `revokePhoneConnect` from code). `config_set` refuses the key (it is `writable: false` in
 * `config/accounts-phone-connect-config.ts`) and no agent tool calls the writers below. The identity is never typed on the phone: it is the
 * Telegram account of the private pairing, written here by the operator or the host.
 *
 * This file imports nothing from the gate, the address or the listener.
 */

export interface PhoneConnectOn {
  state: "on"
  /** Telegram account ids (digits) that may act. */
  telegramIds: readonly string[]
  /** Bot ids (digits, not secret) whose signature is accepted. */
  telegramBotIds: readonly string[]
}

export type PhoneConnectSetting = PhoneConnectOn | { state: "off" } | { state: "invalid"; reason: string }

const ID_RE = /^\d{1,20}$/
const KNOWN_KEYS = new Set(["enabled", "telegramIds", "telegramBotIds"])
/** Longest list read. A larger one is wrong, not clipped. */
export const MAX_PHONE_CONNECT_ENTRIES = 8

function ids(raw: unknown, name: string): readonly string[] | string {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > MAX_PHONE_CONNECT_ENTRIES) return `\`accounts.phoneConnect.${name}\` must be a list of at most ${MAX_PHONE_CONNECT_ENTRIES} entries`
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string" || !ID_RE.test(item)) return `\`accounts.phoneConnect.${name}\` holds an entry that is not digits`
    if (!out.includes(item)) out.push(item)
  }
  return out
}

/** Reads the setting from the `accounts` section of the configuration (anything: it is checked here). */
export function readPhoneConnectSetting(accounts: unknown): PhoneConnectSetting {
  if (accounts === undefined || accounts === null) return { state: "off" }
  if (typeof accounts !== "object" || Array.isArray(accounts)) return { state: "invalid", reason: "`accounts` is not an object" }
  const raw = (accounts as Record<string, unknown>).phoneConnect
  if (raw === undefined) return { state: "off" }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { state: "invalid", reason: "`accounts.phoneConnect` must be an object" }
  const o = raw as Record<string, unknown>
  for (const key of Object.keys(o)) if (!KNOWN_KEYS.has(key)) return { state: "invalid", reason: `\`accounts.phoneConnect\` has an unknown field "${key.slice(0, 40)}"` }
  if (o.enabled !== undefined && typeof o.enabled !== "boolean") return { state: "invalid", reason: "`accounts.phoneConnect.enabled` must be true or false" }
  const telegramIds = ids(o.telegramIds, "telegramIds")
  if (typeof telegramIds === "string") return { state: "invalid", reason: telegramIds }
  const telegramBotIds = ids(o.telegramBotIds, "telegramBotIds")
  if (typeof telegramBotIds === "string") return { state: "invalid", reason: telegramBotIds }
  // Off by default; with no account or no bot to check against there is nothing to open for.
  if (o.enabled !== true || telegramIds.length === 0 || telegramBotIds.length === 0) return { state: "off" }
  return { state: "on", telegramIds, telegramBotIds }
}

/** Reads the setting afresh. Anything that fails to read is "invalid". */
export type PhoneConnectReader = () => Promise<PhoneConnectSetting>

export const readPhoneConnectFromConfig: PhoneConnectReader = async () => {
  try {
    const { loadConfig } = await import("../../config/config.js")
    return readPhoneConnectSetting((await loadConfig()).accounts)
  } catch {
    return { state: "invalid", reason: "the configuration cannot be read" }
  }
}

// --- the writers: the local command and an authorized host only -------------------------------------------------------------------------

type Config = Record<string, unknown>

export type PhoneConnectChange = { ok: true; config: Config } | { ok: false; reason: string }

function section(config: Config): Config {
  const accounts = config.accounts
  return accounts !== null && typeof accounts === "object" && !Array.isArray(accounts) ? { ...(accounts as Config) } : {}
}

/** Pure: the configuration with `telegramId` and `botId` allowed and the switch on. Refuses to rewrite a value that is wrong (the operator fixes it by hand). */
export function withPhoneConnectAllowed(config: Config, input: { telegramId: string; botId: string }): PhoneConnectChange {
  if (!ID_RE.test(input.telegramId)) return { ok: false, reason: "the Telegram account id must be digits" }
  if (!ID_RE.test(input.botId)) return { ok: false, reason: "the bot id must be digits" }
  const current = readPhoneConnectSetting(config.accounts)
  if (current.state === "invalid") return { ok: false, reason: `the current value is not valid (${current.reason}); fix ~/.agentproto/config.json by hand` }
  const accounts = section(config)
  const old = (accounts.phoneConnect ?? {}) as { telegramIds?: string[]; telegramBotIds?: string[] }
  const telegramIds = [...new Set([...(old.telegramIds ?? []), input.telegramId])]
  const telegramBotIds = [...new Set([...(old.telegramBotIds ?? []), input.botId])]
  if (telegramIds.length > MAX_PHONE_CONNECT_ENTRIES || telegramBotIds.length > MAX_PHONE_CONNECT_ENTRIES) return { ok: false, reason: `at most ${MAX_PHONE_CONNECT_ENTRIES} accounts and ${MAX_PHONE_CONNECT_ENTRIES} bots` }
  return { ok: true, config: { ...config, accounts: { ...accounts, phoneConnect: { enabled: true, telegramIds, telegramBotIds } } } }
}

/**
 * Pure: the configuration with one account withdrawn (`telegramId`) or all of them (`all`). Closing never refuses: a value that is wrong is replaced by a closed one.
 * With no account left the switch is off.
 */
export function withPhoneConnectRevoked(config: Config, input: { telegramId?: string; all?: boolean }): PhoneConnectChange {
  if (input.telegramId !== undefined && !ID_RE.test(input.telegramId)) return { ok: false, reason: "the Telegram account id must be digits" }
  if (input.telegramId === undefined && input.all !== true) return { ok: false, reason: "name an account or ask for all" }
  const accounts = section(config)
  const current = readPhoneConnectSetting(config.accounts)
  const old = accounts.phoneConnect !== null && typeof accounts.phoneConnect === "object" && !Array.isArray(accounts.phoneConnect) ? (accounts.phoneConnect as { telegramIds?: unknown; telegramBotIds?: unknown }) : {}
  if (current.state === "invalid" || input.all === true) {
    return { ok: true, config: { ...config, accounts: { ...accounts, phoneConnect: { enabled: false, telegramIds: [], telegramBotIds: [] } } } }
  }
  const telegramIds = (Array.isArray(old.telegramIds) ? (old.telegramIds as string[]) : []).filter(id => id !== input.telegramId)
  const telegramBotIds = Array.isArray(old.telegramBotIds) ? (old.telegramBotIds as string[]) : []
  return { ok: true, config: { ...config, accounts: { ...accounts, phoneConnect: { enabled: telegramIds.length > 0, telegramIds, telegramBotIds } } } }
}

async function update(change: (config: Config) => PhoneConnectChange, path?: string): Promise<PhoneConnectChange> {
  const { loadConfig } = await import("../../config/config.js")
  const { saveConfig } = await import("../../config/save-config.js")
  const out = change((await loadConfig(path)) as Config)
  if (out.ok) await saveConfig(out.config, path)
  return out
}

/** The local command's write (and an authorized host's). Not a tool: nothing an agent calls reaches it. */
export const allowPhoneConnect = (input: { telegramId: string; botId: string }, path?: string): Promise<PhoneConnectChange> => update(c => withPhoneConnectAllowed(c, input), path)
export const revokePhoneConnect = (input: { telegramId?: string; all?: boolean }, path?: string): Promise<PhoneConnectChange> => update(c => withPhoneConnectRevoked(c, input), path)

/** What `status` prints: counts and ids (an account id is not a secret), never anything else. */
export async function phoneConnectStatus(path?: string): Promise<PhoneConnectSetting> {
  try {
    const { loadConfig } = await import("../../config/config.js")
    return readPhoneConnectSetting((await loadConfig(path)).accounts)
  } catch {
    return { state: "invalid", reason: "the configuration cannot be read" }
  }
}
