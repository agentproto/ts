import { warnUninstalledLinkOverrides } from "../../links/read-settings.js"
import { linkPolicyOfFile, telegramPolicyRefusal, type LinkPolicy } from "../../links/settings.js"
/**
 * AIP-53 "Owner opening from a messaging client" — the identity part. The host proves WHO opens an app (a Telegram Mini App proof checked
 * with Telegram's public key), checks that the account is on the owner list and the app may be opened, and hands out a key that is
 * re-checked on every call. What a key may call is decided elsewhere (`decide.ts`, with the closed set of `closed-set.ts`).
 *
 * The flow, each step refusing on its own:
 *   exchange: proof -> code   (single use, 60 s, bound to the app; the proof is bound to the first app it opens)
 *   redeem:   code  -> key    (opaque, 12 h at most, memory only, one app and one account)
 *   handover: key   -> code   (single use, 30 s, same app, account, bot and mark; never past the old key's own end)
 *   call:     key + tool-call -> the checks again, then `decideOwnerTool`
 * With `access.doors.telegram` switched on, every one of these checks also asks the access registry (`access-door.ts`).
 * The key is a kind of its own, carried in its own header (`OWNER_KEY_HEADER`), never as a bearer: it is not a link-session token, a device
 * token or an operator bearer, and the one route that reads it is `POST /apps/:appId/tool-call`.
 */

import { isSameApp, resolveInstalledAppId } from "@agentproto/apps"
import type { KeyObject } from "node:crypto"

import type { IsolationInput } from "../../http/edge.js"
import { telegramChannelAdapter, TELEGRAM_PROVIDER } from "../../messaging/telegram-channel-adapter.js"
import { proofIdentity, type verifyTelegramProof } from "../../messaging/telegram-init-data-ed25519.js"
import { BUTTON_MAX_TTL_SECONDS, checkButtonValue, mintButtonValue } from "./button-value.js"
import { doorSwitchOfFile, readDoorState, type DoorAudit, type DoorReaders, type DoorState, type DoorSwitch } from "./access-door.js"
import { evaluateOwnerEntry, type AccessRefusal, type OwnerOpeningRegistry, type ToolAccess, type ToolCheck, type Verdict } from "./entry.js"
import { loadConfigStrictWithRaw } from "../../config/config-strict.js"
import { DurableProofBindings } from "./proof-bindings.js"
import { readOwnerOpeningSetting, type ImportedOpenGrant, type LauncherSetting, type OwnerOpeningReader, type OwnerOpeningSetting } from "./settings.js"
import { mintAppLinkSessionToken } from "../link-token.js"
import { newSecret, sha256hex, MAX_PROOF_BINDINGS, ProofBindings, RateLimiter, SecretTable, WindowCounter, type Grant } from "./stores.js"

export { OWNER_KEY_HEADER } from "./header.js"
export const CODE_TTL_MS = 60_000
/** A code for another page of the same app (`handover`): single use, 30 s, never past the key that asked for it. */
export const HANDOVER_CODE_TTL_MS = 30_000
export const KEY_TTL_MS = 12 * 60 * 60_000
/** The one app whose key may be traded for a session link (fixed here: nothing a caller sends names it). */
export const SESSION_LINK_APP_ID = "@agentproto/session-chat"
/** A session link token lasts this long (the same default as the link a chat message carries), and never past its key. */
export const SESSION_LINK_TTL_MS = 30 * 60_000
const CODE_PREFIX = "aoc_"
const KEY_PREFIX = "aok_"
/** The longest one read of the configuration, or of the registry, may take. A slower one closes. */
const READ_TIMEOUT_MS = 5_000

export type { AccessRefusal, OwnerOpeningRegistry } from "./entry.js"

export interface OwnerAuditEntry {
  ok: boolean
  /** `page`, `window`, `exchange`, `key`, `handover`, `call`, `session_link`, `button_mint`. */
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
  /** The next four only when the access registry was asked (`access.doors.telegram`): who, and what it answered. Ids and fixed words. */
  identity?: string
  personId?: string
  decision?: string
  bindingId?: string
  /** On an opening, set when the access door asked the registry; the line says `door=off` otherwise (a misspelt key of `config.json` reads as that). */
  door?: "registry"
}
export type OwnerAuditLogger = (entry: OwnerAuditEntry) => void
type LauncherIngressRefusal = "launcher_direct_loopback_required" | "launcher_origin_denied"

/** Ids and fixed words of the access registry: printed only when plain, like the app id (with `:` and capitals, which they use). */
const accessFields = ({ identity, personId, decision, bindingId, door, ok, route }: OwnerAuditEntry): string =>
  Object.entries({ identity, person: personId, decision, binding: bindingId, door: door ?? (ok && (route === "exchange" || route === "launcher_exchange") ? "off" : undefined) })
    .map(([name, value]) => (value === undefined ? "" : ` ${name}=${/^[A-Za-z0-9@][A-Za-z0-9._:/@-]{0,127}$/.test(value) ? value : "(unprintable)"}`))
    .join("")

/** One structured line per opening and per refusal, like `defaultAppLinkAuthLogger`. The app id is printed only when it is a plain id (it comes from the URL). */
export function defaultOwnerAuditLogger(entry: OwnerAuditEntry): void {
  const appId = entry.appId !== undefined && /^[a-z0-9@][a-z0-9._/-]{0,127}$/.test(entry.appId) ? entry.appId : entry.appId === undefined ? "(none)" : "(unprintable)"
  console.error(
    `owner-opening: ${entry.ok ? "ok" : "denied"} route=${entry.route} appId=${appId} telegramUserId=${entry.telegramUserId ?? "(none)"} ` +
      `ip=${/^[0-9a-fA-F:.]{1,45}$/.test(entry.ip ?? "") ? entry.ip : "(unknown)"}${accessFields(entry)}${entry.reason ? ` reason=${entry.reason}` : ""}${entry.tool !== undefined ? ` tool=${/^[A-Za-z0-9_.:@\/-]{1,80}$/.test(entry.tool) ? entry.tool : "(unprintable)"}` : ""}${entry.count !== undefined ? ` count=${entry.count}` : ""}`,
  )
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
  /** Test seams: the strict read of `config.json`, the registry read, and the longest either may take. */
  readConfigFile?: typeof loadConfigStrictWithRaw
  readRegistry?: DoorReaders["readRegistry"]
  readTimeoutMs?: number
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
  | { ok: false; error: "proof_invalid" | "no_access" | "app_unknown" | "app_refused" | "button_invalid" | "proof_bound" | "busy" | "access_unavailable"; message?: string }

export type RedeemResult =
  | { ok: true; key: string; expiresAtMs: number; appId: string }
  | { ok: false; error: "code_invalid" | "access_withdrawn"; message?: string }

export type HandoverResult =
  | { ok: true; code: string; expiresAtMs: number; appId: string }
  | { ok: false; status: 401 | 403; error: "owner_key_expired" | "owner_key_wrong_app" | "owner_access_withdrawn"; message?: string }

export type SessionLinkResult =
  | { ok: true; token: string; exp: number; sessionId: string }
  | { ok: false; status: 401 | 403 | 404 | 429 | 503; error: string; message?: string }

export type KeyCheck =
  /** `fromButton`: opened from the host's own button under the current epoch, judged on the setting of the same read. Required for everything that is more than a read. */
  | { ok: true; appId: string; telegramUserId: string; fromButton?: true; access?: DoorAudit; toolAccess?: ToolAccess }
  | { ok: false; status: 401 | 403; error: "owner_key_expired" | "owner_key_wrong_app" | "owner_access_withdrawn"; access?: DoorAudit; message?: string }

type LauncherError = { ok: false; error: string; message?: string }
/** What a code or a key was opened with: the bot whose proof named the account, which must still be listed at every check. `button` is set only when
 *  it was opened from the host's own button, with the epoch of that value. */
interface OpeningGrant extends Grant {
  botId: string
  launcher?: LauncherGrant
  button?: number
  /** Handover only: the old key's own end, a ceiling for the key this code becomes (and for every later move). */
  notAfterMs?: number
  /** Handover only: the hash of the key that asked for this code. The code is worth nothing once that key is gone. */
  fromKeyRef?: string
}
export type MintButtonResult =
  | { ok: true; value: string; exp: number; appId: string }
  | { ok: false; status: 400 | 403 | 404 | 503; error: AccessRefusal | "bad_request" | "bot_not_listed" | "button_key_unavailable"; message?: string }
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
  redeem(code: string, appId: string, ip: string | undefined): Promise<RedeemResult>
  /**
   * Trades a live key for a single-use 30 s code for another page of the SAME app: same account, bot, button mark and launcher grant,
   * every call check run again, and the new key never past the old key's own end. The old key stays valid until its own end.
   */
  handover(key: string, appId: string, ip: string | undefined): Promise<HandoverResult>
  /** Synchronous: is this a key the daemon issued for this app and not expired? Used by the tunnel gate, which cannot wait. */
  keyLive(key: string, appId: string): boolean
  /** The full per-call check: the key, then everything that can withdraw access, read afresh. */
  checkKey(key: string, appId: string, checkTools?: boolean): Promise<KeyCheck>
  /**
   * Trades a live key of the session app for a link-session token about one agent session, bound to that key (AIP-53, owner opening, session link).
   * The token is the one a chat message's link yields (same claims, same tool scope, same reads); what is added is the tie to the key.
   */
  issueSessionLink(key: string, appId: string, sessionId: unknown, ip: string | undefined): Promise<SessionLinkResult>
  /** Synchronous: does the key a bound token names (the sha256 of the key) still live with its access allowed? Re-read in the background at most every 5 s. */
  linkRefLive(ref: string): boolean
  /** Re-reads the access of the key a bound token names, now, and drops the key when it is withdrawn. */
  linkRefSettle(ref: string): Promise<void>
  /** The same withdrawal checks for ANOTHER app the key's holder reaches through `ui.crossApp`: switch, listed id and bot, installed, not closed by the owner, `access.remote`, not isolated, and the access registry when its door is on. */
  checkTargetApp(key: string, appId: string, checkTools?: ToolCheck): Promise<{ ok: true; appId: string; toolAccess?: ToolAccess } | { ok: false; access?: DoorAudit }>
  /** Synchronous: may a bound session token minted for `tokenAppId` be used on the route of `appId`? Only when that route serves exactly that installed app. */
  linkRefServes(tokenAppId: string, appId: string): boolean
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
  /** The per-client count of the capability list alone: re-reading it never uses up the openings' budget. */
  capabilitiesClientLimiter: RateLimiter
  /** The channel whose proof opened every key of this host. */
  readonly channel: string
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
  // The door judges a duplicate key itself (its switch reads `invalid`), so its read must not throw on one.
  const readConfig = deps.readConfigFile ?? (() => loadConfigStrictWithRaw(undefined, { allowDuplicateKeys: true }))
  /** `work`, or `closed` when it fails or takes too long. */
  const within = <T>(work: () => Promise<T>, closed: T): Promise<T> =>
    new Promise<T>(resolve => {
      const timer = setTimeout(() => resolve(closed), deps.readTimeoutMs ?? READ_TIMEOUT_MS)
      timer.unref?.()
      void work()
        .catch(() => closed)
        .then(value => {
          clearTimeout(timer)
          resolve(value)
        })
    })
  /** One strict read of `config.json` gives both the opening's setting and the door's switch: a check never mixes two versions of the file. */
  const readOpening = (): Promise<{ setting: OwnerOpeningSetting; switch: DoorSwitch; policy: LinkPolicy }> =>
    within<{ setting: OwnerOpeningSetting; switch: DoorSwitch; policy: LinkPolicy }>(async () => {
      const file = await readConfig()
      const policy = linkPolicyOfFile(file)
      warnUninstalledLinkOverrides(policy, deps.registry)
      return { setting: deps.readSetting ? await deps.readSetting() : readOwnerOpeningSetting(file.config.apps), switch: doorSwitchOfFile(file), policy }
    }, { setting: { state: "invalid", reason: "the setting cannot be read" }, switch: "invalid", policy: { state: "invalid" } })
  const readSetting = async (): Promise<OwnerOpeningSetting> => (await readOpening()).setting
  /** The registry, read only when the switch of that same read asks for it. */
  const readDoor = (value: DoorSwitch): Promise<DoorState> =>
    within<DoorState>(() => readDoorState({ readSwitch: async () => value, ...(deps.readRegistry ? { readRegistry: deps.readRegistry } : {}) }), { switch: "invalid" })
  const channel = telegramChannelAdapter(deps.verifyProof)
  const verify = (proof: string, botIds: readonly string[], nowMs: number) =>
    channel.verify(proof, { botIds, nowMs, ...(deps.telegramPublicKey ? { publicKey: deps.telegramPublicKey } : {}) })
  /** What one check reads afresh: the opening's setting and switch, then the registry. */
  const readLive = async (): Promise<{ setting: OwnerOpeningSetting; door: DoorState; policy: LinkPolicy }> => {
    const file = await readOpening()
    return { setting: file.setting, policy: file.policy, door: await readDoor(file.switch) }
  }
  const doorField = (door: DoorState): { door?: "registry" } => (door.switch === "absent" ? {} : { door: "registry" })
  const bindings = deps.proofBindingsPath ? new DurableProofBindings(deps.proofBindingsPath, MAX_PROOF_BINDINGS, now) : new ProofBindings()
  const codes = new SecretTable<OpeningGrant>(512)
  const launcherGrants = new SecretTable<LauncherGrant>(512)
  const ownerLaunches = new RateLimiter(20)
  const keys = new SecretTable<OpeningGrant>(1024)
  const sessionLinkLimiter = new RateLimiter(30)
  /** The last verdict of the withdrawal checks for each key, by its hash: a bound token is judged on it, and it is refreshed in the background.
   *  `refused`: no complete read allows the key at the moment. `check`: the number of the check that recorded it. */
  const verdicts = new Map<string, { at: number; busy: boolean; refused: boolean; check: number }>()
  /** Checks are numbered when they start, so that one which read older information never replaces what a later one found. */
  let checks = 0
  const recordVerdict = (ref: string, check: number, refused: boolean): void => {
    if (keys.getByHash(ref, now()) === undefined || check <= (verdicts.get(ref)?.check ?? 0)) return
    verdicts.set(ref, { at: now(), busy: false, refused, check })
  }
  const postLimiter = new RateLimiter(deps.postLimits?.perClient ?? 20)
  const sessionLinkClientLimiter = new RateLimiter(deps.postLimits?.sessionLinkPerClient ?? 60)
  const capabilitiesClientLimiter = new RateLimiter(120)
  const pageLimiter = new RateLimiter(120)
  const running = new Map<string, number>()
  const maxRunning = deps.callSlotsPerKey ?? 8
  const refusals = new WindowCounter(deps.postLimits?.refusedOverall ?? 3000)
  // Unauthenticated ingress reports have their own bounded, metadata-free audit budget.
  const launcherIngressAudit = {
    launcher_direct_loopback_required: new WindowCounter(1),
    launcher_origin_denied: new WindowCounter(1),
  }

  /** The checks that can withdraw access, in one place: used at opening, at the swap of the code and on every call. Synchronous once `readLive` answered. */
  function evaluate({ policy, ...live }: { setting: OwnerOpeningSetting; door: DoorState; policy: LinkPolicy }, identity: { telegramUserId: string; botId: string }, appIdIn: string, checkTools: ToolCheck = false): Verdict {
    const verdict = evaluateOwnerEntry(live, identity, appIdIn, deps.registry, () => deps.isolation?.(), now, checkTools)
    if (!verdict.ok) return verdict
    // The host's link policy comes last: it only ever refuses what every other check allowed, and what it accepts keeps what the records said (`toolAccess`).
    const { appId, access } = verdict
    // The policy says what is opened in a messaging client: an app the page only manages (`"manage"`) is not judged by it.
    const message = checkTools === "manage" ? undefined : telegramPolicyRefusal(policy, appId, deps.registry.getApp(appId)?.ui?.linkRoute, isSameApp)
    if (!message) return verdict
    return { ok: false, refusal: "access_refused", message, linkPolicyRefusal: policy.state === "invalid" ? "invalid" : "on", ...(access ? { access } : {}) }
  }

  const fromButton = (grant: OpeningGrant | undefined, setting: OwnerOpeningSetting): boolean =>
    grant?.button !== undefined && setting.state === "on" && grant.button === (setting.buttonEpoch ?? 0)
  /** The message of a refusal, as the fields of an answer. */
  const messageOf = (verdict: Verdict): { message?: string } => (!verdict.ok && verdict.message ? { message: verdict.message } : {})

  /** The epoch to mark an opening with: none without a value, a refusal for a value that is not valid. */
  function markOf(button: unknown, setting: { buttonEpoch?: number }, appId: string, proof: { userId: string; botId: string }, nowMs: number): { ok: true; epoch?: number } | { ok: false; reason: string } {
    if (button === undefined) return { ok: true }
    const epoch = setting.buttonEpoch ?? 0
    const check = checkButtonValue(button, { app: appId, account: proof.userId, bot: proof.botId, epoch }, nowMs, deps.buttonKeyPath)
    return check.ok ? { ok: true, epoch } : { ok: false, reason: `button_${check.reason}` }
  }

  const sameLauncher = (a: LauncherSetting, b: LauncherSetting): boolean =>
    a.appId === b.appId && a.origin === b.origin && a.credentialFile === b.credentialFile

  function launcherAccess(live: { setting: OwnerOpeningSetting; door: DoorState; policy: LinkPolicy }, grant: LauncherGrant, appId: string, checkTools: ToolCheck = false): Verdict {
    const { setting } = live
    if (setting.state !== "on" || !setting.launcher || !sameLauncher(setting.launcher, grant.launcher)) return { ok: false, refusal: "switch_off" }
    const own = evaluate(live, grant, grant.appId)
    if (!own.ok) return own
    const target = evaluate(live, grant, appId, checkTools)
    if (!target.ok) return target
    // The launcher's list says what is opened through it, like the closed list: an app the page only manages is not held to it.
    return checkTools === "manage" || setting.launcher.allowedApps.some(id => isSameApp(id, target.appId)) ? target : { ok: false, refusal: "app_closed" }
  }

  function launcherRefusal(route: string, error: string, ip: string | undefined, appId?: string, telegramUserId?: string, refused?: Verdict): LauncherError {
    audit({ ok: false, route, reason: error, ip, appId, telegramUserId, ...refused?.access })
    return { ok: false, error, ...(refused ? messageOf(refused) : {}) }
  }

  async function exchange(initData: string, appIdIn: string, ip: string | undefined, button?: unknown): Promise<ExchangeResult> {
    const base = { route: "exchange", appId: appIdIn, ...(ip ? { ip } : {}) }
    const refuse = (error: Extract<ExchangeResult, { ok: false }>["error"], reason: string, telegramUserId?: string, refused?: Verdict): ExchangeResult => {
      audit({ ok: false, ...base, ...(telegramUserId ? { telegramUserId } : {}), reason, ...refused?.access })
      return { ok: false, error, ...(refused ? messageOf(refused) : {}) }
    }
    const file = await readOpening()
    const { setting } = file
    // Switched off, empty or unreadable: the same answer for any proof and any app, whatever exists.
    if (setting.state !== "on" || setting.telegramIds.length === 0 || setting.telegramBotIds.length === 0) return refuse("no_access", "switch_off")
    const proof = verify(initData, setting.telegramBotIds, now())
    if (!proof.ok) return refuse("proof_invalid", `proof_${proof.error}`)
    const userId = proof.identity.subject
    // The registry is read only for an authentic proof.
    const live = { setting, policy: file.policy, door: await readDoor(file.switch) }
    const nowMs = now()
    if (proof.expiresAtMs <= nowMs) return refuse("proof_invalid", "proof_expired")
    // From here to the code, nothing awaits: two exchanges for two apps cannot both win with one proof.
    const verdict = evaluate(live, { telegramUserId: userId, botId: proof.botId }, appIdIn)
    if (!verdict.ok) {
      // The proof is accepted (authentic, fresh, for an accepted bot) once the account is listed: only then may the answer tell an unknown app from a refused one.
      if (verdict.refusal === "switch_off" || verdict.refusal === "not_listed" || verdict.refusal === "bot_not_listed" || verdict.refusal === "access_refused") return refuse("no_access", verdict.refusal, userId, verdict)
      if (verdict.refusal === "access_unavailable") return refuse("access_unavailable", verdict.refusal, userId, verdict)
      // With the door on, one same answer whether the app is installed, closed or unknown; the audit line keeps the reason.
      if (live.door.switch !== "absent") return refuse("no_access", verdict.refusal, userId, verdict)
      return refuse(verdict.refusal === "app_unknown" ? "app_unknown" : "app_refused", verdict.refusal, userId, verdict)
    }
    // Judged before the proof is bound, so a refused value changes nothing.
    const mark = markOf(button, setting, verdict.appId, { userId, botId: proof.botId }, nowMs)
    if (!mark.ok) return refuse("button_invalid", mark.reason, userId)
    const marked = mark.epoch
    const bound = bindings.bind(proof.proofHash, verdict.appId, proof.expiresAtMs, nowMs, marked === undefined ? "app" : "button")
    if (bound === "other_app") return refuse("proof_bound", "proof_bound_to_other_app", userId)
    if (bound !== "bound") return refuse("busy", bound === "full" ? "binding_table_full" : "binding_store_unavailable", userId)
    const code = newSecret(CODE_PREFIX)
    const expiresAtMs = nowMs + CODE_TTL_MS
    codes.put(code, { appId: verdict.appId, telegramUserId: userId, botId: proof.botId, expiresAtMs, button: marked }, nowMs)
    audit({ ok: true, ...base, appId: verdict.appId, telegramUserId: userId, ...doorField(live.door), ...verdict.access })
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
    const live = await readLive()
    const verdict = evaluate(live, grant, grant.appId)
    const launched = grant.launcher ? launcherAccess(live, grant.launcher, grant.appId) : undefined
    if (launched && !launched.ok) {
      audit({ ok: false, ...base, reason: "launcher_access_withdrawn", ...launched.access })
      return { ok: false, error: "access_withdrawn", ...messageOf(launched) }
    }
    if (!verdict.ok) {
      audit({ ok: false, ...base, telegramUserId: grant.telegramUserId, reason: verdict.refusal, ...verdict.access })
      return { ok: false, error: "access_withdrawn", ...messageOf(verdict) }
    }
    const key = newSecret(KEY_PREFIX)
    const nowKey = now()
    // A handover code carries the end of the old key: the new key never outlives it, however many moves came before.
    const expiresAtMs = Math.min(nowKey + KEY_TTL_MS, grant.notAfterMs ?? Number.POSITIVE_INFINITY)
    if (grant.fromKeyRef !== undefined && keys.getByHash(grant.fromKeyRef, nowKey) === undefined) {
      audit({ ok: false, ...base, telegramUserId: grant.telegramUserId, reason: "source_key_gone" })
      return { ok: false, error: "access_withdrawn" }
    }
    if (expiresAtMs <= nowKey) {
      audit({ ok: false, ...base, telegramUserId: grant.telegramUserId, reason: "key_ceiling_reached" })
      return { ok: false, error: "access_withdrawn" }
    }
    keys.put(key, { appId: verdict.appId, telegramUserId: grant.telegramUserId, botId: grant.botId, expiresAtMs, launcher: grant.launcher, button: grant.button }, nowKey)
    audit({ ok: true, ...base, appId: verdict.appId, telegramUserId: grant.telegramUserId, ...verdict.access })
    return { ok: true, key, expiresAtMs, appId: verdict.appId }
  }

  async function handover(key: string, appIdIn: string, ip: string | undefined): Promise<HandoverResult> {
    const base = { route: "handover", appId: appIdIn, ...(ip ? { ip } : {}) }
    const nowMs = now()
    const grant = keys.get(key, nowMs)
    if (grant === undefined) {
      audit({ ok: false, ...base, reason: "owner_key_expired" })
      return { ok: false, status: 401, error: "owner_key_expired" }
    }
    if (!sameAppAs(grant.appId, appIdIn)) {
      audit({ ok: false, ...base, telegramUserId: grant.telegramUserId, reason: "owner_key_wrong_app" })
      return { ok: false, status: 403, error: "owner_key_wrong_app" }
    }
    // The same checks as a normal call, with the tools judged too (a withdrawn account, a closed app, the door, the registry, the launcher).
    const { checked } = await judgeKey(key, appIdIn, true)
    if (!checked.ok) {
      audit({ ok: false, ...base, telegramUserId: grant.telegramUserId, reason: checked.error, ...(checked.access ?? {}) })
      return { ok: false, status: checked.status, error: checked.error, ...(checked.message ? { message: checked.message } : {}) }
    }
    const t = now()
    // The end of this key is the ceiling: it may not have moved while the checks were reading.
    const live = keys.get(key, t)
    const ceiling = live === undefined ? t : Math.min(grant.expiresAtMs, live.expiresAtMs)
    if (ceiling <= t) {
      audit({ ok: false, ...base, telegramUserId: grant.telegramUserId, reason: "owner_key_expired" })
      return { ok: false, status: 401, error: "owner_key_expired" }
    }
    const code = newSecret(CODE_PREFIX)
    const expiresAtMs = Math.min(t + HANDOVER_CODE_TTL_MS, ceiling)
    codes.put(code, { appId: checked.appId, telegramUserId: grant.telegramUserId, botId: grant.botId, expiresAtMs, launcher: grant.launcher, button: grant.button, notAfterMs: ceiling, fromKeyRef: sha256hex(key) }, t)
    audit({ ok: true, ...base, appId: checked.appId, telegramUserId: checked.telegramUserId, ...(checked.access ?? {}) })
    return { ok: true, code, expiresAtMs, appId: checked.appId }
  }

  /** A read that failed or cannot be used proves nothing either way. */
  const unreadable = (setting: OwnerOpeningSetting, verdict: Verdict): boolean =>
    setting.state === "invalid" || (!verdict.ok && (verdict.refusal === "access_unavailable" || verdict.linkPolicyRefusal === "invalid"))

  /**
   * Re-reads the access of one key, by its hash. A real refusal drops the key with every token bound to it. After a failed or unusable read the
   * key is kept and refused until a complete fresh read allows it.
   */
  async function revalidate(ref: string): Promise<void> {
    const grant = keys.getByHash(ref, now())
    if (grant === undefined) {
      verdicts.delete(ref)
      return
    }
    const check = ++checks
    const prior = verdicts.get(ref)
    verdicts.set(ref, { at: prior?.at ?? now(), busy: true, refused: prior?.refused ?? true, check: prior?.check ?? 0 })
    try {
      const live = await readLive()
      const verdict = grant.launcher ? launcherAccess(live, grant.launcher, grant.appId, true) : evaluate(live, grant, grant.appId, true)
      // A session link is the owner's own: without the page tools it ends, and the key stays good for the page.
      if (verdict.ok && verdict.toolAccess === "screen") recordVerdict(ref, check, true)
      // A bound token exists only for a key opened from the button: a new epoch ends it too.
      else if (verdict.ok && fromButton(grant, live.setting)) recordVerdict(ref, check, false)
      else if (unreadable(live.setting, verdict)) {
        if (!prior?.refused && !verdict.ok) audit({ ok: false, route: "revalidate", appId: grant.appId, telegramUserId: grant.telegramUserId, reason: verdict.refusal, ...verdict.access })
        recordVerdict(ref, check, true)
      } else {
        // Access that is allowed lands here only when the key's button was withdrawn (a new epoch).
        audit({ ok: false, route: "revalidate", appId: grant.appId, telegramUserId: grant.telegramUserId, reason: verdict.ok ? "button_withdrawn" : verdict.refusal, ...verdict.access })
        keys.dropByHash(ref)
        verdicts.delete(ref)
      }
    } catch {
      // No verdict at all: refused until a complete read allows the key. Without this the entry keeps what it said before, for good.
      recordVerdict(ref, check, true)
    }
  }

  const sameAppAs = (granted: string, routeApp: string): boolean => {
    const resolved = resolveInstalledAppId(deps.registry, routeApp)
    return resolved !== undefined ? isSameApp(granted, resolved) : isSameApp(granted, routeApp)
  }

  /** The check of one key, with its number. A refusal closes its session links at once. */
  async function judgeKey(key: string, appId: string, checkTools = false): Promise<{ checked: KeyCheck; check: number }> {
    const check = ++checks
    const answer = (checked: KeyCheck) => ({ checked, check })
    const grant = keys.get(key, now())
    if (grant === undefined) return answer({ ok: false, status: 401, error: "owner_key_expired" })
    if (!sameAppAs(grant.appId, appId)) return answer({ ok: false, status: 403, error: "owner_key_wrong_app" })
    const live = await readLive()
    const verdict = grant.launcher
      ? launcherAccess(live, grant.launcher, grant.appId, checkTools)
      : evaluate(live, grant, grant.appId, checkTools)
    if (!verdict.ok) {
      const ref = sha256hex(key)
      if (verdict.linkPolicyRefusal === "on" && check > (verdicts.get(ref)?.check ?? 0)) {
        keys.dropByHash(ref)
        verdicts.delete(ref)
      } else recordVerdict(ref, check, true)
      return answer({ ok: false, status: 403, error: "owner_access_withdrawn", ...(verdict.access ? { access: verdict.access } : {}), ...messageOf(verdict) })
    }
    if (verdict.toolAccess !== undefined && resolveInstalledAppId(deps.registry, appId) !== verdict.appId) {
      return answer({ ok: false, status: 403, error: "owner_key_wrong_app" })
    }
    const button = fromButton(grant, live.setting) ? { fromButton: true as const } : {}
    return answer({ ok: true, appId: verdict.appId, telegramUserId: grant.telegramUserId, ...button, ...(verdict.access ? { access: verdict.access } : {}), ...(verdict.toolAccess ? { toolAccess: verdict.toolAccess } : {}) })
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
      const file = await readOpening()
      const { setting } = file
      if (setting.state !== "on" || !setting.launcher || !sameLauncher(setting.launcher, launcher)) return refuse("launcher_disabled")
      const proof = verify(initData, setting.telegramBotIds, now())
      if (!proof.ok) return refuse("proof_invalid")
      const userId = proof.identity.subject
      const door = await readDoor(file.switch)
      const t = now()
      if (proof.expiresAtMs <= t) return refuse("proof_invalid")
      const verdict = evaluate({ setting, door, policy: file.policy }, { telegramUserId: userId, botId: proof.botId }, launcher.appId)
      if (!verdict.ok) return launcherRefusal(route, "launcher_access_denied", ip, undefined, undefined, verdict)
      // Judged before the proof is bound, so a refused value changes nothing.
      const mark = markOf(button, setting, verdict.appId, { userId, botId: proof.botId }, t)
      if (!mark.ok) {
        audit({ ok: false, route, reason: mark.reason, appId: verdict.appId, telegramUserId: userId, ip, ...verdict.access })
        return { ok: false, error: "button_invalid" }
      }
      const bound = bindings.bind(proof.proofHash, verdict.appId, proof.expiresAtMs, t, "launcher")
      if (bound === "other_app") return refuse("proof_bound")
      if (bound !== "bound") return launcherRefusal(route, "busy", ip, verdict.appId, userId)
      const grant = newSecret("aol_")
      launcherGrants.put(grant, { launcher, appId: verdict.appId, telegramUserId: userId, botId: proof.botId, expiresAtMs: proof.expiresAtMs, remaining: 10, button: mark.epoch }, t)
      audit({ ok: true, route, appId: verdict.appId, telegramUserId: userId, ip, ...doorField(door), ...verdict.access })
      return { ok: true, grant, expiresAtMs: proof.expiresAtMs }
    },
    async launch(secret, appId, launcher, ip) {
      const route = "launch"
      const live = await readLive()
      const t = now()
      const grant = launcherGrants.get(secret, t)
      const refuse = (error: string, refused?: Verdict) => launcherRefusal(route, error, ip, appId, grant?.telegramUserId, refused)
      if (!grant || !sameLauncher(grant.launcher, launcher)) return refuse("launcher_grant_invalid")
      const target = launcherAccess(live, grant, appId)
      if (!target.ok) return refuse("launcher_target_denied", target)
      if (grant.remaining === 0 || !ownerLaunches.take(grant.telegramUserId, t)) return refuse("launcher_limit")
      grant.remaining -= 1
      const code = newSecret(CODE_PREFIX)
      const expiresAtMs = t + CODE_TTL_MS
      codes.put(code, { appId: target.appId, telegramUserId: grant.telegramUserId, botId: grant.botId, expiresAtMs, launcher: grant, button: grant.button }, t)
      audit({ ok: true, route, appId: target.appId, telegramUserId: grant.telegramUserId, ip, ...target.access })
      return { ok: true, code, appId: target.appId, expiresAtMs }
    },
    exchange,
    redeem,
    handover,
    async mintButton(input, ip) {
      const route = "button_mint"
      const { appId, accountId, botId, ttlSeconds } = input
      const refuse = (status: 400 | 403 | 404 | 503, error: Extract<MintButtonResult, { ok: false }>["error"], access?: DoorAudit): MintButtonResult => {
        audit({ ok: false, route, reason: error, ...(typeof appId === "string" ? { appId } : {}), ...(ip ? { ip } : {}), ...access })
        return { ok: false, status, error }
      }
      if (typeof appId !== "string" || typeof accountId !== "string" || typeof botId !== "string" || typeof ttlSeconds !== "number" ||
          !Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > BUTTON_MAX_TTL_SECONDS) return refuse(400, "bad_request")
      const live = await readLive()
      const verdict = evaluate(live, { telegramUserId: accountId, botId }, appId)
      if (!verdict.ok) {
        const status = verdict.refusal === "app_unknown" ? 404 : verdict.refusal === "access_unavailable" ? 503 : 403
        return { ...refuse(status, verdict.refusal, verdict.access), ...(verdict.linkPolicyRefusal ? messageOf(verdict) : {}) }
      }
      const { setting } = live
      if (setting.state !== "on") return refuse(403, "switch_off")
      const exp = Math.floor(now() / 1000) + ttlSeconds
      let value: string
      try {
        value = mintButtonValue({ app: verdict.appId, account: accountId, bot: botId, exp, epoch: setting.buttonEpoch ?? 0 }, deps.buttonKeyPath)
      } catch {
        return refuse(503, "button_key_unavailable")
      }
      audit({ ok: true, route, appId: verdict.appId, telegramUserId: accountId, ...(ip ? { ip } : {}), ...verdict.access })
      return { ok: true, value, exp, appId: verdict.appId }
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
    checkKey: async (key, appId, checkTools) => (await judgeKey(key, appId, checkTools)).checked,
    async issueSessionLink(key, appIdIn, sessionId, ip) {
      const route = "session_link"
      const refuse = (status: 401 | 403 | 404 | 429 | 503, error: string, telegramUserId?: string, access?: DoorAudit): SessionLinkResult => {
        audit({ ok: false, route, appId: SESSION_LINK_APP_ID, reason: error, ...(telegramUserId ? { telegramUserId } : {}), ...(ip ? { ip } : {}), ...access })
        return { ok: false, status, error }
      }
      const grant = keys.get(key, now())
      if (grant === undefined) return refuse(401, "owner_key_expired")
      // Only the key of the session app: any other app's key is refused, before anything else is read.
      if (!isSameApp(grant.appId, SESSION_LINK_APP_ID) || !sameAppAs(grant.appId, appIdIn)) return refuse(403, "owner_key_wrong_app", grant.telegramUserId)
      const { checked, check } = await judgeKey(key, appIdIn, true)
      if (!checked.ok) return { ...refuse(checked.status, checked.error, grant.telegramUserId, checked.access), ...(checked.message ? { message: checked.message } : {}) }
      // The link carries the owner's tool access: an account that may only open the screen gets none, and its key stays good for the page.
      if (checked.toolAccess === "screen") return refuse(403, "tool_access_required", checked.telegramUserId)
      if (!checked.fromButton) return refuse(403, "button_required", checked.telegramUserId)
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
        // The installed app that was judged: the token is honoured on its route alone, not on another id of the same app.
        appId: checked.appId,
        claims: { sessionId: sessionId as string, telegramUserId: checked.telegramUserId, ownerKeyRef: sha256hex(key), ...(ip ? { authIp: ip } : {}) },
        ttlMs,
        ...(deps.linkKeyPath ? { keyPath: deps.linkKeyPath } : {}),
      })
      for (const ref of verdicts.keys()) if (keys.getByHash(ref, t) === undefined) verdicts.delete(ref)
      recordVerdict(sha256hex(key), check, false)
      audit({ ok: true, route, appId: SESSION_LINK_APP_ID, telegramUserId: checked.telegramUserId, reason: `session=${sessionId}`, ...(ip ? { ip } : {}), ...checked.access })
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
      if (!v.busy && (v.refused || t - v.at >= 5000)) void revalidate(ref)
      return !v.refused
    },
    linkRefSettle: revalidate,
    async checkTargetApp(key, appId, checkTools) {
      const grant = keys.get(key, now())
      if (grant === undefined) return { ok: false }
      const live = await readLive()
      const verdict = grant.launcher && live.door.switch !== "absent"
        ? launcherAccess(live, grant.launcher, appId, checkTools)
        : evaluate(live, grant, appId, checkTools)
      return verdict.ok ? { ok: true, appId: verdict.appId, ...(verdict.toolAccess ? { toolAccess: verdict.toolAccess } : {}) } : { ok: false, ...(verdict.access ? { access: verdict.access } : {}) }
    },
    linkRefServes: (tokenAppId, appId) => resolveInstalledAppId(deps.registry, appId) === tokenAppId,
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
    capabilitiesClientLimiter,
    channel: TELEGRAM_PROVIDER,
    pageLimiter,
    now,
  }
}
