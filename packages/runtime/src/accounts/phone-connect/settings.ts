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
 * `config/accounts-phone-connect-config.ts`) and no dedicated agent tool is wired to the writers below. (A file write by an agent is outside
 * this: the same as for every other owner-only key.) The identity is never typed on the phone: it is the
 * Telegram account of the private pairing, written here by the operator or the host.
 *
 * This file imports nothing from the gate, the address or the listener.
 */

import type { PhoneConnectAudit } from "./audit.js"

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

type FailureCode = "invalid_input" | "invalid_setting" | "write_lost" | "internal_error"
export type PhoneConnectChange = { ok: true; config: Config; setting: PhoneConnectSetting } | { ok: false; reason: string; code: FailureCode }
export type PhoneConnectWrite = { ok: true; setting: PhoneConnectSetting } | { ok: false; reason: string }

function section(config: Config): Config {
  const accounts = config.accounts
  return accounts !== null && typeof accounts === "object" && !Array.isArray(accounts) ? { ...(accounts as Config) } : {}
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [])

function finish(config: Config, accounts: Config, value: { enabled: boolean; telegramIds: string[]; telegramBotIds: string[] }): PhoneConnectChange {
  const next = { ...config, accounts: { ...accounts, phoneConnect: value } }
  return { ok: true, config: next, setting: readPhoneConnectSetting(next.accounts) }
}

/**
 * Pure: the configuration with `telegramId` and `botId` allowed and the switch on. When the access is closed (`enabled` not true) it starts from
 * empty lists, so an account or a bot left behind by an earlier withdrawal never comes back with it. Refuses to rewrite a value that is wrong
 * (the operator fixes it by hand).
 */
export function withPhoneConnectAllowed(config: Config, input: { telegramId: string; botId: string }): PhoneConnectChange {
  if (!ID_RE.test(input.telegramId)) return { ok: false, reason: "the Telegram account id must be digits", code: "invalid_input" }
  if (!ID_RE.test(input.botId)) return { ok: false, reason: "the bot id must be digits", code: "invalid_input" }
  const current = readPhoneConnectSetting(config.accounts)
  if (current.state === "invalid") return { ok: false, reason: `the current value is not valid (${current.reason}); fix ~/.agentproto/config.json by hand`, code: "invalid_setting" }
  const accounts = section(config)
  const old = (accounts.phoneConnect !== null && typeof accounts.phoneConnect === "object" ? accounts.phoneConnect : {}) as { enabled?: unknown; telegramIds?: unknown; telegramBotIds?: unknown }
  // "Closed" is the state the setting reads as (off, or switched on with nothing to check against), not the `enabled` flag alone.
  const open = current.state === "on"
  const telegramIds = [...new Set([...(open ? asList(old.telegramIds) : []), input.telegramId])]
  const telegramBotIds = [...new Set([...(open ? asList(old.telegramBotIds) : []), input.botId])]
  if (telegramIds.length > MAX_PHONE_CONNECT_ENTRIES || telegramBotIds.length > MAX_PHONE_CONNECT_ENTRIES) return { ok: false, reason: `at most ${MAX_PHONE_CONNECT_ENTRIES} accounts and ${MAX_PHONE_CONNECT_ENTRIES} bots`, code: "invalid_input" }
  return finish(config, accounts, { enabled: true, telegramIds, telegramBotIds })
}

/**
 * Pure: the configuration with one account withdrawn (`telegramId`) or all of them (`all`). Closing never refuses: a value that is wrong is replaced by a closed one.
 * With no account left the switch is off and the bots are cleared too.
 */
export function withPhoneConnectRevoked(config: Config, input: { telegramId?: string; all?: boolean }): PhoneConnectChange {
  if (input.telegramId !== undefined && !ID_RE.test(input.telegramId)) return { ok: false, reason: "the Telegram account id must be digits", code: "invalid_input" }
  if (input.telegramId === undefined && input.all !== true) return { ok: false, reason: "name an account or ask for all", code: "invalid_input" }
  const accounts = section(config)
  const current = readPhoneConnectSetting(config.accounts)
  if (current.state === "invalid" || input.all === true) return finish(config, accounts, { enabled: false, telegramIds: [], telegramBotIds: [] })
  const old = (accounts.phoneConnect !== null && typeof accounts.phoneConnect === "object" ? accounts.phoneConnect : {}) as { telegramIds?: unknown; telegramBotIds?: unknown }
  const telegramIds = asList(old.telegramIds).filter(id => id !== input.telegramId)
  // A revoke never opens anything. A setting that reads closed stays closed whatever it holds (the lists keep what is left); one that reads
  // open stays open for the accounts that remain, and the last one leaving closes it and clears the bots.
  if (current.state !== "on") return finish(config, accounts, { enabled: false, telegramIds, telegramBotIds: asList(old.telegramBotIds) })
  return finish(config, accounts, telegramIds.length > 0 ? { enabled: true, telegramIds, telegramBotIds: asList(old.telegramBotIds) } : { enabled: false, telegramIds: [], telegramBotIds: [] })
}

/**
 * The configuration as a JSON object, read STRICTLY: no file is `{}`, but a file that exists and cannot be read, is not JSON or is not an object
 * throws. The tolerant `loadConfig` answers `{}` for those, and a writer that started from it would erase the whole file.
 */
export async function readConfigStrict(path?: string): Promise<Config> {
  const { readFile } = await import("node:fs/promises")
  const { CONFIG_FILE_PATH } = await import("../../config/save-config.js")
  let raw: string
  try {
    raw = await readFile(path ?? CONFIG_FILE_PATH(), "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {}
    throw new Error("the configuration file exists but cannot be read")
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error("the configuration file exists but is not valid JSON")
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("the configuration file exists but is not a JSON object")
  return parsed as Config
}

export interface PhoneConnectWriteOptions {
  /** A configuration file other than the default one (tests). */
  path?: string
  /** Where the change is recorded (time, action, account id); none by default. */
  audit?: PhoneConnectAudit
  /** Test seam: runs right after our write, before it is read back (another writer's copy landing on top of ours). Only code sets it. */
  afterSave?: () => void | Promise<void>
}

/** Runs `fn` while holding a lock file next to the configuration, so two writers of this setting never interleave their read, change and write. */
async function withFileLock<T>(target: string, fn: () => Promise<T>): Promise<T> {
  const { open, stat, unlink } = await import("node:fs/promises")
  const lock = `${target}.lock`
  const deadline = Date.now() + 5_000
  for (;;) {
    try {
      const handle = await open(lock, "wx", 0o600)
      await handle.writeFile(String(process.pid))
      await handle.close()
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
      // A lock older than 30 s belongs to a writer that died: take it over.
      const age = await stat(lock).then(s => Date.now() - s.mtimeMs, () => 0)
      if (age > 30_000) {
        await unlink(lock).catch(() => undefined)
        continue
      }
      if (Date.now() > deadline) throw new Error("another writer holds the configuration file")
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  try {
    return await fn()
  } finally {
    await unlink(lock).catch(() => undefined)
  }
}

/** How many times a change that was overwritten by another writer is re-read and applied again before it is reported as lost. */
const WRITE_ATTEMPTS = 3

async function update(action: "allow" | "revoke", telegramUserId: string | undefined, change: (config: Config) => PhoneConnectChange, opts: PhoneConnectWriteOptions): Promise<PhoneConnectWrite> {
  const record = (ok: boolean, reason?: FailureCode) => opts.audit?.record({ action, ok, ...(ok || reason === undefined ? {} : { reason }), ...(telegramUserId !== undefined && ID_RE.test(telegramUserId) ? { telegramUserId } : {}) })
  const fail = (reason: string, code: FailureCode): PhoneConnectWrite => { record(false, code); return { ok: false, reason } }
  const { saveConfig, CONFIG_FILE_PATH } = await import("../../config/save-config.js")
  try {
    return await withFileLock(opts.path ?? CONFIG_FILE_PATH(), async () => {
      for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
        let before: Config
        try {
          before = await readConfigStrict(opts.path)
        } catch (err) {
          return fail(`${(err as Error).message}; nothing was written, fix or move the file`, "invalid_setting")
        }
        const out = change(before)
        if (!out.ok) return fail(out.reason, out.code)
        try {
          await saveConfig(out.config, opts.path)
          await opts.afterSave?.()
          // Read it back: a writer outside this lock (`config set`, an editor) that read the file just before ours may have put its own copy over it.
          // A change that was overwritten is applied again to what is there now, a few times, before it is reported as lost.
          const after = readPhoneConnectSetting((await readConfigStrict(opts.path)).accounts)
          if (JSON.stringify(after) === JSON.stringify(out.setting)) {
            record(true)
            return { ok: true, setting: out.setting }
          }
        } catch {
          return fail("the configuration could not be written or read back", "internal_error")
        }
      }
      return fail("the write was lost (the file kept changing while it was written); run `status` and try again", "write_lost")
    })
  } catch {
    return fail("another writer holds the configuration file; try again", "internal_error")
  }
}

/** The local command's write (and an authorized host's). Not a tool: no agent tool is wired to it, and `config_set` refuses the key. */
export const allowPhoneConnect = (input: { telegramId: string; botId: string }, opts: PhoneConnectWriteOptions = {}): Promise<PhoneConnectWrite> =>
  update("allow", input.telegramId, c => withPhoneConnectAllowed(c, input), opts)
export const revokePhoneConnect = (input: { telegramId?: string; all?: boolean }, opts: PhoneConnectWriteOptions = {}): Promise<PhoneConnectWrite> =>
  update("revoke", input.telegramId, c => withPhoneConnectRevoked(c, input), opts)

/** What `status` prints: ids (an account id is not a secret), never anything else. A file that cannot be read is "invalid", never "off". */
export async function phoneConnectStatus(path?: string): Promise<PhoneConnectSetting> {
  try {
    return readPhoneConnectSetting((await readConfigStrict(path)).accounts)
  } catch (err) {
    return { state: "invalid", reason: (err as Error).message }
  }
}
