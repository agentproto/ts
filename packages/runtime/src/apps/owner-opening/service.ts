/**
 * AIP-53 "Owner opening from a messaging client" — the identity part. The host proves WHO opens an app (a Telegram Mini App proof checked
 * with Telegram's public key), checks that the account is on the owner list and the app may be opened, and hands out a key that is
 * re-checked on every call. What a key may call is decided elsewhere (`decide.ts`, with the closed set of `closed-set.ts`).
 *
 * The flow, each step refusing on its own:
 *   exchange: proof -> code   (single use, 60 s, bound to the app; the proof is bound to the first app it opens)
 *   redeem:   code  -> key    (opaque, 12 h at most, memory only, one app and one account)
 *   call:     key + tool-call -> the checks again, then `decideOwnerTool`
 * The key is a kind of its own, carried in its own header (`OWNER_KEY_HEADER`), never as a bearer: it is not a link-session token, a device
 * token or an operator bearer, and the one route that reads it is `POST /apps/:appId/tool-call`.
 */

import { isSameApp, resolveInstalledAppId } from "@agentproto/apps"
import type { KeyObject } from "node:crypto"

import { isolatedTargetOf, type IsolationInput } from "../../http/edge.js"
import { proofIdentity, verifyTelegramProof } from "../../messaging/telegram-init-data-ed25519.js"
import { BUTTON_MAX_TTL_SECONDS, checkButtonValue, mintButtonValue } from "./button-value.js"
import { DurableProofBindings } from "./proof-bindings.js"
import { readOwnerOpeningFromConfig, type ImportedOpenGrant, type LauncherSetting, type OwnerOpeningReader, type OwnerOpeningSetting } from "./settings.js"
import { mintAppLinkSessionToken } from "../link-token.js"
import { newSecret, sha256hex, ProofBindings, RateLimiter, SecretTable, WindowCounter, type Grant } from "./stores.js"

export { OWNER_KEY_HEADER } from "./header.js"
export const CODE_TTL_MS = 60_000
export const KEY_TTL_MS = 12 * 60 * 60_000
/** The one app whose key may be traded for a session link (fixed here: nothing a caller sends names it). */
export const SESSION_LINK_APP_ID = "@agentproto/session-chat"
/** A session link token lasts this long (the same default as the link a chat message carries), and never past its key. */
export const SESSION_LINK_TTL_MS = 30 * 60_000
const CODE_PREFIX = "aoc_"
const KEY_PREFIX = "aok_"

/** Why an access is refused. Never shown as such to a caller that has not proved the account (see `publicExchangeError`). */
export type AccessRefusal = "switch_off" | "not_listed" | "app_unknown" | "app_closed" | "remote_denied" | "app_isolated"

export interface OwnerAuditEntry {
  ok: boolean
  /** `page`, `exchange`, `key`, `call`, `session_link`, `button_mint`. */
  route: string
  appId?: string
  telegramUserId?: string
  /** A fixed word, never a proof, a code or a key. */
  reason?: string
  /** The client's address (behind a tunnel, the one the tunnel reports), sanitized. */
  ip?: string
  /** On a refused call: the tool id it named, printed only when it is plain characters (it comes from the caller). */
  tool?: string
  /** Only on the summary line: how many refusal lines were left out. */
  count?: number
}
export type OwnerAuditLogger = (entry: OwnerAuditEntry) => void
type LauncherIngressRefusal = "launcher_direct_loopback_required" | "launcher_origin_denied"

/** One structured line per opening and per refusal, like `defaultAppLinkAuthLogger`. The app id is printed only when it is a plain id (it comes from the URL). */
export function defaultOwnerAuditLogger(entry: OwnerAuditEntry): void {
  const appId = entry.appId !== undefined && /^[a-z0-9@][a-z0-9._/-]{0,127}$/.test(entry.appId) ? entry.appId : entry.appId === undefined ? "(none)" : "(unprintable)"
  console.error(
    `owner-opening: ${entry.ok ? "ok" : "denied"} route=${entry.route} appId=${appId} telegramUserId=${entry.telegramUserId ?? "(none)"} ` +
      `ip=${/^[0-9a-fA-F:.]{1,45}$/.test(entry.ip ?? "") ? entry.ip : "(unknown)"}${entry.reason ? ` reason=${entry.reason}` : ""}${entry.tool !== undefined ? ` tool=${/^[A-Za-z0-9_.:@\/-]{1,80}$/.test(entry.tool) ? entry.tool : "(unprintable)"}` : ""}${entry.count !== undefined ? ` count=${entry.count}` : ""}`,
  )
}

export interface OwnerOpeningRegistry {
  getApp(appId: string): { access?: { remote?: boolean } } | undefined
}

/** What `link-auth` is told: go on, the proof already served another use or has expired, or the use cannot be recorded. */
export type LinkProofUse = "ok" | "used" | "unavailable"

export interface OwnerOpeningDeps {
  registry: OwnerOpeningRegistry
  /** The apps served on their own origin; read at each check. */
  isolation?: () => IsolationInput | undefined
  /** Default: the live configuration. */
  readSetting?: OwnerOpeningReader
  now?: () => number
  audit?: OwnerAuditLogger
  /** Test seam: only code that builds the service can set it; no setting or environment variable reaches it. */
  telegramPublicKey?: KeyObject
  verifyProof?: typeof verifyTelegramProof
  /** Durable binding state shared by daemons with the same home. Ephemeral runtimes omit it. */
  proofBindingsPath?: string
  /** Per minute: the POSTs per client (default 20), and the refused POSTs overall (default 3000), a cost guard that never turns a valid request away. */
  postLimits?: { perClient: number; refusedOverall: number; sessionLinkPerClient?: number }
  /** Calls running at once per key (default 8). */
  callSlotsPerKey?: number
  /** The session records, to tell an agent session from a terminal, a command, a browser or an external client. Without it no session link is issued. */
  sessions?: { get(id: string): { kind?: string } | undefined }
  /** Where the link-session signing key lives (default: the daemon's own); the same path the gate verifies with. */
  linkKeyPath?: string
  /** Where the button value key lives (default: the daemon's own). */
  buttonKeyPath?: string
}

export type ExchangeResult =
  | { ok: true; code: string; expiresAtMs: number; appId: string }
  | { ok: false; error: "proof_invalid" | "no_access" | "app_unknown" | "app_refused" | "button_invalid" | "proof_bound" | "busy" }

export type RedeemResult =
  | { ok: true; key: string; expiresAtMs: number; appId: string }
  | { ok: false; error: "code_invalid" | "access_withdrawn" }

export type SessionLinkResult =
  | { ok: true; token: string; exp: number; sessionId: string }
  | { ok: false; status: 401 | 403 | 404 | 429 | 503; error: string }

export type KeyCheck =
  | { ok: true; appId: string; telegramUserId: string }
  | { ok: false; status: 401 | 403; error: "owner_key_expired" | "owner_key_wrong_app" | "owner_access_withdrawn" }

type LauncherError = { ok: false; error: string }
/** A code or a key; `button` is set only when it was opened from the host's own button, with the epoch of that value. */
type OpeningGrant = Grant & { launcher?: LauncherGrant; button?: number }
export type MintButtonResult =
  | { ok: true; value: string; exp: number; appId: string }
  | { ok: false; status: 400 | 403 | 404 | 503; error: AccessRefusal | "bad_request" | "bot_not_listed" | "button_key_unavailable" }
interface LauncherGrant extends Grant {
  /** The launcher itself was opened from the host's own button, with the epoch of that value: the keys it gives are marked the same. */
  button?: number
  botId: string
  launcher: LauncherSetting
  remaining: number
}

export interface OwnerOpening {
  launcherSetting(): Promise<LauncherSetting | undefined>
  /** `button`: as for `exchange`, with a value made for the launcher's own app. */
  startLauncher(proof: string, launcher: LauncherSetting, ip: string | undefined, button?: unknown): Promise<{ ok: true; grant: string; expiresAtMs: number } | LauncherError>
  launch(grant: string, appId: string, launcher: LauncherSetting, ip: string | undefined): Promise<Extract<ExchangeResult, { ok: true }> | LauncherError>
  /** `button` is what the host's button carried: absent, the code and its key are not marked; present and not valid, refused. */
  exchange(initData: string, appId: string, ip: string | undefined, button?: unknown): Promise<ExchangeResult>
  /** `link-auth` about to use a proof it has checked: it is bound to that one link (by its signed payload) unless the opening is off. */
  useLinkProof(initData: string, botId: string, signedPayload: string): Promise<LinkProofUse>
  /** Makes a button value for a listed account and bot and an open app. The caller must already have proved it is the operator. */
  mintButton(input: Record<string, unknown>, ip: string | undefined): Promise<MintButtonResult>
  /** Was this key opened from the host's own button, under the current epoch? Unknown reads as no. Required for everything that is more than a read. */
  openedFromButton(key: string): Promise<boolean>
  redeem(code: string, appId: string, ip: string | undefined): Promise<RedeemResult>
  /** Synchronous: is this a key the daemon issued for this app and not expired? Used by the tunnel gate, which cannot wait. */
  keyLive(key: string, appId: string): boolean
  /** The full per-call check: the key, then everything that can withdraw access, read afresh. */
  checkKey(key: string, appId: string): Promise<KeyCheck>
  /**
   * Trades a live key of the session app for a link-session token about one agent session, bound to that key (AIP-53, owner opening, session link).
   * The token is the one a chat message's link yields (same claims, same tool scope, same reads); what is added is the tie to the key.
   */
  issueSessionLink(key: string, appId: string, sessionId: unknown, ip: string | undefined): Promise<SessionLinkResult>
  /** Synchronous: does the key a bound token names (the sha256 of the key) still live with its access allowed? Re-read in the background at most every 5 s. */
  linkRefLive(ref: string): boolean
  /** Re-reads the access of the key a bound token names, now, and drops the key when it is withdrawn. */
  linkRefSettle(ref: string): Promise<void>
  /** The same withdrawal checks for ANOTHER app the key's holder reaches through `ui.crossApp`: switch, listed id, installed, not closed by the owner, `access.remote`, not isolated. */
  checkTargetApp(telegramUserId: string, appId: string): Promise<{ ok: true; appId: string } | { ok: false }>
  /** The owner's agreement for this app's imported tools (`apps.ownerOpening.importedOpen`), read afresh. Undefined when there is none, the opening is off or the setting is invalid. */
  importedOpenGrant(appId: string): Promise<ImportedOpenGrant | undefined>
  audit: OwnerAuditLogger
  auditLauncherIngressRefusal(route: "launcher_exchange" | "launch", reason: LauncherIngressRefusal): void
  /** The cheap form of the key check, before the body is read: `expired` (unknown or expired), `wrong_app`, or `ok`. Synchronous: nothing is read from the setting. */
  keyShape(key: string, appId: string): "ok" | "expired" | "wrong_app"
  /** One of the calls a key may run at once (8). Undefined when they are all taken. The returned function gives the slot back; call it once, when the work really ended. */
  takeCallSlot(key: string): (() => void) | undefined
  /** Charges one refused POST to the overall budget; false once it is spent (the route then answers 429 for refusals only). */
  chargeRefusal(): boolean
  postLimiter: RateLimiter
  /** The per-client count of the session link route alone: opening sessions never uses up the openings' budget. */
  sessionLinkClientLimiter: RateLimiter
  pageLimiter: RateLimiter
  now(): number
}

export function createOwnerOpening(deps: OwnerOpeningDeps): OwnerOpening {
  const now = deps.now ?? Date.now
  const sink = deps.audit ?? defaultOwnerAuditLogger
  // A flood of refused requests must not fill the disk: openings are always written; refusals are capped per minute, a client's
  // "rate_limited" is written once per window, and one summary line says how many were left out.
  const MAX_REFUSAL_LINES = 60
  const win = { start: 0, lines: 0, left: 0, limited: new Set<string>() }
  const audit: OwnerAuditLogger = entry => {
    if (entry.ok) return sink(entry)
    const t = now()
    if (t - win.start >= 60_000) {
      if (win.left > 0) sink({ ok: false, route: "summary", reason: "refusals_not_logged", count: win.left })
      win.start = t
      win.lines = 0
      win.left = 0
      win.limited.clear()
    }
    if (entry.reason === "rate_limited") {
      const who = entry.ip ?? "(unknown)"
      if (win.limited.has(who) || win.limited.size >= 1024) { win.left += 1; return }
      win.limited.add(who)
    }
    if (win.lines >= MAX_REFUSAL_LINES) { win.left += 1; return }
    win.lines += 1
    sink(entry)
  }
  const reader = deps.readSetting ?? readOwnerOpeningFromConfig
  /** A reader that fails reads as "invalid", which closes every check. */
  const readSetting = async (): Promise<OwnerOpeningSetting> => {
    try {
      return await reader()
    } catch {
      return { state: "invalid", reason: "the setting cannot be read" }
    }
  }
  const verifyProof = deps.verifyProof ?? verifyTelegramProof
  const verify = (proof: string, botIds: readonly string[], nowMs: number) =>
    verifyProof(proof, { botIds, nowMs, ...(deps.telegramPublicKey ? { publicKey: deps.telegramPublicKey } : {}) })
  const bindings = deps.proofBindingsPath ? new DurableProofBindings(deps.proofBindingsPath) : new ProofBindings()
  const codes = new SecretTable<OpeningGrant>(512)
  const launcherGrants = new SecretTable<LauncherGrant>(512)
  const ownerLaunches = new RateLimiter(20)
  const keys = new SecretTable<OpeningGrant>(1024)
  const sessionLinkLimiter = new RateLimiter(30)
  /** The last verdict of the withdrawal checks for each key, by its hash: a bound token is judged on it, and it is refreshed in the background. */
  const verdicts = new Map<string, { at: number; busy: boolean }>()
  const postLimiter = new RateLimiter(deps.postLimits?.perClient ?? 20)
  const sessionLinkClientLimiter = new RateLimiter(deps.postLimits?.sessionLinkPerClient ?? 60)
  const pageLimiter = new RateLimiter(120)
  const running = new Map<string, number>()
  const maxRunning = deps.callSlotsPerKey ?? 8
  const refusals = new WindowCounter(deps.postLimits?.refusedOverall ?? 3000)
  // Unauthenticated ingress reports have their own bounded, metadata-free audit budget.
  const launcherIngressAudit = {
    launcher_direct_loopback_required: new WindowCounter(1),
    launcher_origin_denied: new WindowCounter(1),
  }

  /** The checks that can withdraw access, in one place: used at opening, at the swap of the code and on every call. Synchronous once the setting is read. */
  function evaluate(setting: OwnerOpeningSetting, telegramUserId: string, appIdIn: string): { ok: true; appId: string } | { ok: false; refusal: AccessRefusal } {
    if (setting.state !== "on" || setting.telegramIds.length === 0 || setting.telegramBotIds.length === 0) return { ok: false, refusal: "switch_off" }
    if (!setting.telegramIds.includes(telegramUserId)) return { ok: false, refusal: "not_listed" }
    const appId = resolveInstalledAppId(deps.registry, appIdIn)
    const app = appId === undefined ? undefined : deps.registry.getApp(appId)
    if (appId === undefined || app === undefined) return { ok: false, refusal: "app_unknown" }
    if (setting.closedApps.some(closed => isSameApp(closed, appId))) return { ok: false, refusal: "app_closed" }
    if (app.access?.remote === false) return { ok: false, refusal: "remote_denied" }
    // An isolated app is served on this machine only; a setting that cannot be read closes every app.
    if (isolatedTargetOf(deps.isolation?.(), appId) !== undefined) return { ok: false, refusal: "app_isolated" }
    return { ok: true, appId }
  }

  const fromButton = (grant: OpeningGrant | undefined, setting: OwnerOpeningSetting): boolean =>
    grant?.button !== undefined && setting.state === "on" && grant.button === (setting.buttonEpoch ?? 0)

  /** The epoch to mark an opening with: none without a value, a refusal for a value that is not valid. */
  function markOf(button: unknown, setting: { buttonEpoch?: number }, appId: string, proof: { userId: string; botId: string }, nowMs: number): { ok: true; epoch?: number } | { ok: false; reason: string } {
    if (button === undefined) return { ok: true }
    const epoch = setting.buttonEpoch ?? 0
    const check = checkButtonValue(button, { app: appId, account: proof.userId, bot: proof.botId, epoch }, nowMs, deps.buttonKeyPath)
    return check.ok ? { ok: true, epoch } : { ok: false, reason: `button_${check.reason}` }
  }

  const sameLauncher = (a: LauncherSetting, b: LauncherSetting): boolean =>
    a.appId === b.appId && a.origin === b.origin && a.credentialFile === b.credentialFile

  function launcherAccess(setting: OwnerOpeningSetting, grant: LauncherGrant, appId: string) {
    if (setting.state !== "on" || !setting.launcher || !sameLauncher(setting.launcher, grant.launcher) ||
        !setting.telegramBotIds.includes(grant.botId) || !evaluate(setting, grant.telegramUserId, grant.appId).ok) return undefined
    const target = evaluate(setting, grant.telegramUserId, appId)
    return target.ok && setting.launcher.allowedApps.some(id => isSameApp(id, target.appId)) ? target : undefined
  }

  function launcherRefusal(route: string, error: string, ip: string | undefined, appId?: string, telegramUserId?: string): LauncherError {
    audit({ ok: false, route, reason: error, ip, appId, telegramUserId })
    return { ok: false, error }
  }

  async function exchange(initData: string, appIdIn: string, ip: string | undefined, button?: unknown): Promise<ExchangeResult> {
    const base = { route: "exchange", appId: appIdIn, ...(ip ? { ip } : {}) }
    const refuse = (error: Extract<ExchangeResult, { ok: false }>["error"], reason: string, telegramUserId?: string): ExchangeResult => {
      audit({ ok: false, ...base, ...(telegramUserId ? { telegramUserId } : {}), reason })
      return { ok: false, error }
    }
    const setting = await readSetting()
    // Switched off, empty or unreadable: the same answer for any proof and any app, whatever exists.
    if (setting.state !== "on" || setting.telegramIds.length === 0 || setting.telegramBotIds.length === 0) return refuse("no_access", "switch_off")
    const nowMs = now()
    const proof = verify(initData, setting.telegramBotIds, nowMs)
    if (!proof.ok) return refuse("proof_invalid", `proof_${proof.error}`)
    if (proof.expiresAtMs <= nowMs) return refuse("proof_invalid", "proof_expired")
    // From here to the code, nothing awaits: two exchanges for two apps cannot both win with one proof.
    const verdict = evaluate(setting, proof.userId, appIdIn)
    if (!verdict.ok) {
      // The proof is accepted (authentic, fresh, for an accepted bot) once the account is listed: only then may the answer tell an unknown app from a refused one.
      if (verdict.refusal === "switch_off" || verdict.refusal === "not_listed") return refuse("no_access", verdict.refusal, proof.userId)
      return refuse(verdict.refusal === "app_unknown" ? "app_unknown" : "app_refused", verdict.refusal, proof.userId)
    }
    // Judged before the proof is bound, so a refused value changes nothing.
    const mark = markOf(button, setting, verdict.appId, proof, nowMs)
    if (!mark.ok) return refuse("button_invalid", mark.reason, proof.userId)
    const marked = mark.epoch
    const bound = bindings.bind(proof.proofHash, verdict.appId, proof.expiresAtMs, nowMs, marked === undefined ? "app" : "button")
    if (bound === "other_app") return refuse("proof_bound", "proof_bound_to_other_app", proof.userId)
    if (bound !== "bound") return refuse("busy", bound === "full" ? "binding_table_full" : "binding_store_unavailable", proof.userId)
    const code = newSecret(CODE_PREFIX)
    const expiresAtMs = nowMs + CODE_TTL_MS
    codes.put(code, { appId: verdict.appId, telegramUserId: proof.userId, expiresAtMs, button: marked }, nowMs)
    audit({ ok: true, ...base, appId: verdict.appId, telegramUserId: proof.userId })
    return { ok: true, code, expiresAtMs, appId: verdict.appId }
  }

  async function redeem(code: string, appIdIn: string, ip: string | undefined): Promise<RedeemResult> {
    const base = { route: "key", appId: appIdIn, ...(ip ? { ip } : {}) }
    const nowMs = now()
    // Single use: taken out before anything else is judged, so a refused attempt burns the code too.
    const grant = codes.take(code, nowMs)
    if (grant === undefined) {
      audit({ ok: false, ...base, reason: "code_unknown_or_used_or_expired" })
      return { ok: false, error: "code_invalid" }
    }
    const resolved = resolveInstalledAppId(deps.registry, appIdIn)
    if (resolved === undefined || !isSameApp(resolved, grant.appId)) {
      audit({ ok: false, ...base, telegramUserId: grant.telegramUserId, reason: "code_for_another_app" })
      return { ok: false, error: "code_invalid" }
    }
    const setting = await readSetting()
    const verdict = evaluate(setting, grant.telegramUserId, grant.appId)
    if (grant.launcher && !launcherAccess(setting, grant.launcher, grant.appId)) {
      audit({ ok: false, ...base, reason: "launcher_access_withdrawn" })
      return { ok: false, error: "access_withdrawn" }
    }
    if (!verdict.ok) {
      audit({ ok: false, ...base, telegramUserId: grant.telegramUserId, reason: verdict.refusal })
      return { ok: false, error: "access_withdrawn" }
    }
    const key = newSecret(KEY_PREFIX)
    const expiresAtMs = now() + KEY_TTL_MS
    keys.put(key, { appId: verdict.appId, telegramUserId: grant.telegramUserId, expiresAtMs, launcher: grant.launcher, button: grant.button }, nowMs)
    audit({ ok: true, ...base, appId: verdict.appId, telegramUserId: grant.telegramUserId })
    return { ok: true, key, expiresAtMs, appId: verdict.appId }
  }

  /** Re-reads the access of one key, by its hash; a key whose access is withdrawn (or whose setting cannot be read) is dropped with every token bound to it. */
  async function revalidate(ref: string): Promise<void> {
    const grant = keys.getByHash(ref, now())
    if (grant === undefined) {
      verdicts.delete(ref)
      return
    }
    const prior = verdicts.get(ref)
    verdicts.set(ref, { at: prior?.at ?? now(), busy: true })
    const setting = await readSetting()
    const verdict = grant.launcher ? launcherAccess(setting, grant.launcher, grant.appId) : evaluate(setting, grant.telegramUserId, grant.appId)
    // A bound token exists only for a key opened from the button: a new epoch ends it too.
    if (verdict?.ok && fromButton(grant, setting)) verdicts.set(ref, { at: now(), busy: false })
    else {
      keys.dropByHash(ref)
      verdicts.delete(ref)
    }
  }

  const sameAppAs = (granted: string, routeApp: string): boolean => {
    const resolved = resolveInstalledAppId(deps.registry, routeApp)
    return resolved !== undefined ? isSameApp(granted, resolved) : isSameApp(granted, routeApp)
  }

  return {
    auditLauncherIngressRefusal(route, reason) {
      if (launcherIngressAudit[reason].charge(now())) sink({ ok: false, route, reason })
    },
    async useLinkProof(initData, botId, signedPayload) {
      // An invalid setting still records: the record does not need the setting, and signed links keep opening.
      if ((await readSetting()).state === "off") return "ok"
      const proof = proofIdentity(initData, botId)
      if (proof === undefined) return "unavailable"
      // The use is this one link, not its app. The time is taken after the last await.
      const bound = bindings.bind(proof.proofHash, sha256hex(signedPayload), proof.expiresAtMs, now(), "link")
      if (bound === "bound") return "ok"
      return bound === "other_app" || bound === "expired" ? "used" : "unavailable"
    },
    async launcherSetting() {
      const setting = await readSetting()
      return setting.state === "on" ? setting.launcher : undefined
    },
    async startLauncher(initData, launcher, ip, button) {
      const route = "launcher_exchange"
      const refuse = (error: string) => launcherRefusal(route, error, ip)
      const setting = await readSetting()
      if (setting.state !== "on" || !setting.launcher || !sameLauncher(setting.launcher, launcher)) return refuse("launcher_disabled")
      const t = now()
      const proof = verify(initData, setting.telegramBotIds, t)
      if (!proof.ok || proof.expiresAtMs <= t) return refuse("proof_invalid")
      const verdict = evaluate(setting, proof.userId, launcher.appId)
      if (!verdict.ok) return refuse("launcher_access_denied")
      // Judged before the proof is bound, so a refused value changes nothing.
      const mark = markOf(button, setting, verdict.appId, proof, t)
      if (!mark.ok) {
        audit({ ok: false, route, reason: mark.reason, appId: verdict.appId, telegramUserId: proof.userId, ip })
        return { ok: false, error: "button_invalid" }
      }
      const bound = bindings.bind(proof.proofHash, verdict.appId, proof.expiresAtMs, t, "launcher")
      if (bound === "other_app") return refuse("proof_bound")
      if (bound !== "bound") return launcherRefusal(route, "busy", ip, verdict.appId, proof.userId)
      const grant = newSecret("aol_")
      launcherGrants.put(grant, { launcher, appId: verdict.appId, telegramUserId: proof.userId, botId: proof.botId, expiresAtMs: proof.expiresAtMs, remaining: 10, button: mark.epoch }, t)
      audit({ ok: true, route, appId: verdict.appId, telegramUserId: proof.userId, ip })
      return { ok: true, grant, expiresAtMs: proof.expiresAtMs }
    },
    async launch(secret, appId, launcher, ip) {
      const route = "launch"
      const setting = await readSetting()
      const t = now()
      const grant = launcherGrants.get(secret, t)
      const refuse = (error: string) => launcherRefusal(route, error, ip, appId, grant?.telegramUserId)
      if (!grant || !sameLauncher(grant.launcher, launcher)) return refuse("launcher_grant_invalid")
      const target = launcherAccess(setting, grant, appId)
      if (!target) return refuse("launcher_target_denied")
      if (grant.remaining === 0 || !ownerLaunches.take(grant.telegramUserId, t)) return refuse("launcher_limit")
      grant.remaining -= 1
      const code = newSecret(CODE_PREFIX)
      const expiresAtMs = t + CODE_TTL_MS
      codes.put(code, { appId: target.appId, telegramUserId: grant.telegramUserId, expiresAtMs, launcher: grant, button: grant.button }, t)
      audit({ ok: true, route, appId: target.appId, telegramUserId: grant.telegramUserId, ip })
      return { ok: true, code, appId: target.appId, expiresAtMs }
    },
    exchange,
    redeem,
    async mintButton(input, ip) {
      const route = "button_mint"
      const { appId, accountId, botId, ttlSeconds } = input
      const refuse = (status: 400 | 403 | 404 | 503, error: Extract<MintButtonResult, { ok: false }>["error"]): MintButtonResult => {
        audit({ ok: false, route, reason: error, ...(typeof appId === "string" ? { appId } : {}), ...(ip ? { ip } : {}) })
        return { ok: false, status, error }
      }
      if (typeof appId !== "string" || typeof accountId !== "string" || typeof botId !== "string" || typeof ttlSeconds !== "number" ||
          !Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > BUTTON_MAX_TTL_SECONDS) return refuse(400, "bad_request")
      const setting = await readSetting()
      const verdict = evaluate(setting, accountId, appId)
      if (!verdict.ok) return refuse(verdict.refusal === "app_unknown" ? 404 : 403, verdict.refusal)
      if (setting.state !== "on" || !setting.telegramBotIds.includes(botId)) return refuse(403, "bot_not_listed")
      const exp = Math.floor(now() / 1000) + ttlSeconds
      let value: string
      try {
        value = mintButtonValue({ app: verdict.appId, account: accountId, bot: botId, exp, epoch: setting.buttonEpoch ?? 0 }, deps.buttonKeyPath)
      } catch {
        return refuse(503, "button_key_unavailable")
      }
      audit({ ok: true, route, appId: verdict.appId, telegramUserId: accountId, ...(ip ? { ip } : {}) })
      return { ok: true, value, exp, appId: verdict.appId }
    },
    async openedFromButton(key) {
      const grant = keys.get(key, now())
      return grant !== undefined && fromButton(grant, await readSetting())
    },
    keyShape: (key, appId) => {
      const g = keys.get(key, now())
      return g === undefined ? "expired" : sameAppAs(g.appId, appId) ? "ok" : "wrong_app"
    },
    takeCallSlot: key => {
      const n = running.get(key) ?? 0
      if (n >= maxRunning) return undefined
      running.set(key, n + 1)
      let given = false
      return () => {
        if (given) return
        given = true
        const left = (running.get(key) ?? 1) - 1
        if (left <= 0) running.delete(key)
        else running.set(key, left)
      }
    },
    keyLive: (key, appId) => {
      const g = keys.get(key, now())
      return g !== undefined && sameAppAs(g.appId, appId)
    },
    async checkKey(key, appId) {
      const grant = keys.get(key, now())
      if (grant === undefined) return { ok: false, status: 401, error: "owner_key_expired" }
      if (!sameAppAs(grant.appId, appId)) return { ok: false, status: 403, error: "owner_key_wrong_app" }
      const setting = await readSetting()
      const verdict = grant.launcher
        ? launcherAccess(setting, grant.launcher, grant.appId)
        : evaluate(setting, grant.telegramUserId, grant.appId)
      if (!verdict?.ok) return { ok: false, status: 403, error: "owner_access_withdrawn" }
      return { ok: true, appId: verdict.appId, telegramUserId: grant.telegramUserId }
    },
    async issueSessionLink(key, appIdIn, sessionId, ip) {
      const route = "session_link"
      const refuse = (status: 401 | 403 | 404 | 429 | 503, error: string, telegramUserId?: string): SessionLinkResult => {
        audit({ ok: false, route, appId: SESSION_LINK_APP_ID, reason: error, ...(telegramUserId ? { telegramUserId } : {}), ...(ip ? { ip } : {}) })
        return { ok: false, status, error }
      }
      const grant = keys.get(key, now())
      if (grant === undefined) return refuse(401, "owner_key_expired")
      // Only the key of the session app: any other app's key is refused, before anything else is read.
      if (!isSameApp(grant.appId, SESSION_LINK_APP_ID) || !sameAppAs(grant.appId, appIdIn)) return refuse(403, "owner_key_wrong_app", grant.telegramUserId)
      const checked = await this.checkKey(key, appIdIn)
      if (!checked.ok) return refuse(checked.status, checked.error, grant.telegramUserId)
      if (!(await this.openedFromButton(key))) return refuse(403, "button_required", checked.telegramUserId)
      if (!sessionLinkLimiter.take(checked.telegramUserId, now())) return refuse(429, "rate_limited", checked.telegramUserId)
      if (deps.sessions === undefined) return refuse(503, "session_link_unavailable", checked.telegramUserId)
      // An exact id of an agent session: no name, no terminal, command, browser or external client.
      const record = typeof sessionId === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(sessionId) ? deps.sessions.get(sessionId) : undefined
      if (record === undefined || record.kind !== "agent-cli") return refuse(404, "session_not_found", checked.telegramUserId)
      const t = now()
      const keyExpires = keys.get(key, t)?.expiresAtMs ?? t
      const ttlMs = Math.min(SESSION_LINK_TTL_MS, keyExpires - t)
      if (ttlMs <= 1000) return refuse(401, "owner_key_expired", checked.telegramUserId)
      const { token, exp } = mintAppLinkSessionToken({
        appId: SESSION_LINK_APP_ID,
        claims: { sessionId: sessionId as string, telegramUserId: checked.telegramUserId, ownerKeyRef: sha256hex(key), ...(ip ? { authIp: ip } : {}) },
        ttlMs,
        ...(deps.linkKeyPath ? { keyPath: deps.linkKeyPath } : {}),
      })
      for (const ref of verdicts.keys()) if (keys.getByHash(ref, t) === undefined) verdicts.delete(ref)
      verdicts.set(sha256hex(key), { at: t, busy: false })
      audit({ ok: true, route, appId: SESSION_LINK_APP_ID, telegramUserId: checked.telegramUserId, reason: `session=${sessionId}`, ...(ip ? { ip } : {}) })
      return { ok: true, token, exp, sessionId: sessionId as string }
    },
    linkRefLive(ref) {
      const t = now()
      if (keys.getByHash(ref, t) === undefined) {
        verdicts.delete(ref)
        return false
      }
      const v = verdicts.get(ref)
      // No verdict for a key that lives: refused now (fail closed), re-read for the next call.
      if (v === undefined) {
        void revalidate(ref)
        return false
      }
      if (!v.busy && t - v.at >= 5000) void revalidate(ref)
      return true
    },
    linkRefSettle: revalidate,
    async checkTargetApp(telegramUserId, appId) {
      const verdict = evaluate(await readSetting(), telegramUserId, appId)
      return verdict.ok ? { ok: true, appId: verdict.appId } : { ok: false }
    },
    async importedOpenGrant(appId) {
      const setting = await readSetting()
      if (setting.state !== "on") return undefined
      for (const [id, grant] of setting.importedOpen ?? []) if (sameAppAs(id, appId)) return grant
      return undefined
    },
    audit,
    chargeRefusal: () => refusals.charge(now()),
    postLimiter,
    sessionLinkClientLimiter,
    pageLimiter,
    now,
  }
}
