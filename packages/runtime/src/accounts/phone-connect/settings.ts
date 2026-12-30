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
import { INVALID_LINK_POLICY_WRITE } from "../../links/settings.js"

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
    // Read as the writers read it: a file the revoke command refuses to edit closes this door too. A missing file is still "off".
    const { loadConfigStrict } = await import("../../config/config-strict.js")
    return readPhoneConnectSetting((await loadConfigStrict()).accounts)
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

/** The configuration, read strictly (`loadConfigStrict`: absent is `{}`, an unreadable file throws) with the exact text it came from. */
async function readConfigRaw(path?: string, forWrite = false): Promise<{ config: Config; raw: string | null }> {
  const { loadConfigStrictWithRaw } = await import("../../config/config-strict.js")
  return (await loadConfigStrictWithRaw(path, { forWrite })) as { config: Config; raw: string | null }
}

export interface PhoneConnectWriteOptions {
  /** A configuration file other than the default one (tests). */
  path?: string
  /** Where the change is recorded (time, action, account id); none by default. */
  audit?: PhoneConnectAudit
  /** Test seam: runs between the read and the commit (another writer's change landing in between). Only code sets it. */
  beforeCommit?: () => void | Promise<void>
  /** Test seam: runs right after our write, before it is read back (another writer's copy landing on top of ours). Only code sets it. */
  afterSave?: () => void | Promise<void>
}

/**
 * How many times a REVOKE that was overtaken by another writer is re-read and applied again. An `allow` is never retried: applied again on
 * top of a closure that landed right after its write, it would reopen what was just closed. It reports the write as lost and the operator
 * decides.
 */
const REVOKE_ATTEMPTS = 8

/**
 * One write point, no lock file: the change is computed from the bytes read and committed only if the file still holds exactly those bytes
 * (checked right before the rename, whoever the other writer is: this command, `config set`, an editor). Nothing to steal, to expire or to
 * clean up. A write whose commit was refused is NEVER reported as done, even when the file now reads like what we meant (a closed setting
 * that still holds the account): a revoke applies itself again on what is there, an allow reports the write as lost.
 * Two cases remain, until a lock shared by every writer of the configuration exists (required before 2b):
 *  (a) a writer that changes the file between the check and the rename (microseconds) is overwritten, a closure included; the read-back then
 *      sees our own value;
 *  (b) a writer like `config set` that read the file before our revoke and writes after it puts the revoked account back; the window lasts
 *      as long as its own work, and nothing here can see it.
 */
async function update(action: "allow" | "revoke", telegramUserId: string | undefined, change: (config: Config) => PhoneConnectChange, opts: PhoneConnectWriteOptions): Promise<PhoneConnectWrite> {
  const record = (ok: boolean, reason?: FailureCode) => opts.audit?.record({ action, ok, ...(ok || reason === undefined ? {} : { reason }), ...(telegramUserId !== undefined && ID_RE.test(telegramUserId) ? { telegramUserId } : {}) })
  const fail = (reason: string, code: FailureCode): PhoneConnectWrite => { record(false, code); return { ok: false, reason } }
  const { saveConfig, CONFIG_FILE_PATH, InvalidLinkPolicyWriteError } = await import("../../config/save-config.js")
  const { readFileSync } = await import("node:fs")
  const target = opts.path ?? CONFIG_FILE_PATH()
  const attempts = action === "revoke" ? REVOKE_ATTEMPTS : 1
  const { withConfigLock, ConfigLockError } = await import("../../config/config-lock.js")
  // Under the configuration lock, which the other writers that were migrated take too (`config set`, the slots; the list is in docs/reference/phone-connect-owner-access.md):
  // none of them can write between our read and our commit. The ones not migrated yet still can.
  // No lock in time: nothing is written, and it is said so (for a revoke, that the account may still have access).
  try {
    return await withConfigLock(target, () => writeLoop())
  } catch (err) {
    if (!(err instanceof ConfigLockError)) throw err
    return fail(action === "revoke" ? `${err.message}; the account may still have access` : err.message, "internal_error")
  }

  async function writeLoop(): Promise<PhoneConnectWrite> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let before: { config: Config; raw: string | null }
    try {
      before = await readConfigRaw(opts.path, true)
    } catch (err) {
      const message = (err as Error).message
      return fail(message.includes(INVALID_LINK_POLICY_WRITE) ? message : `${message.replace(/; nothing was written.*$/, "")}; nothing was written, fix or move the file`, "invalid_setting")
    }
    const out = change(before.config)
    if (!out.ok) return fail(out.reason, out.code)
    let committed = false
    const unchanged = (): boolean => {
      try {
        committed = readFileSync(target, "utf8") === before.raw
      } catch (err) {
        committed = before.raw === null && (err as NodeJS.ErrnoException).code === "ENOENT"
      }
      return committed
    }
    try {
      await opts.beforeCommit?.()
      await saveConfig(out.config, opts.path, { commitIf: unchanged })
      await opts.afterSave?.()
    } catch (err) {
      if (err instanceof InvalidLinkPolicyWriteError) return fail(err.message, "invalid_setting")
      return fail("the configuration could not be written", "internal_error")
    }
    let after: PhoneConnectSetting
    try {
      after = readPhoneConnectSetting((await readConfigRaw(opts.path)).config.accounts)
    } catch {
      return fail("the configuration could not be read back", "internal_error")
    }
    // Done only if the commit was accepted AND what is on disk reads as meant. An abandoned commit leaves the other writer's file, which can read the
    // same (closed is closed) while still holding the account: comparing the state alone would call that a success.
    if (committed && JSON.stringify(after) === JSON.stringify(out.setting)) {
      record(true)
      return { ok: true, setting: out.setting }
    }
    if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, 10 * attempt))
  }
  return fail(action === "revoke" ? "the write was lost (the file changed while it was written); the account may still have access: run `status` and try again" : "the write was lost (the file changed while it was written); run `status` and try again", "write_lost")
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
    return readPhoneConnectSetting((await readConfigRaw(path)).config.accounts)
  } catch (err) {
    return { state: "invalid", reason: (err as Error).message }
  }
}
