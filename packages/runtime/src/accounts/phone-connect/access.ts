/**
 * Owner access to the phone connection page, as pure interfaces: no route, no page, no listener. The door that serves it comes later and
 * calls these; nothing here imports the gate, the address or the listener.
 *
 * The chain, each link bound to the one before:
 *
 *   private Telegram proof (Ed25519, 5 min, at most 60 s ahead; `messaging/telegram-init-data-ed25519.ts`, the same check owner opening uses)
 *     -> `exchange`: a page key, in memory only, until the opening closes and at most 30 minutes after it opened
 *     -> `check`:    at every request; the setting is read again each time, so withdrawing the account acts on the next call.
 *
 * The identity is the Telegram account of the private pairing (`accounts.phoneConnect.telegramIds`), never something typed. A proof made in a
 * group, channel or inline context (a `chat_type` that is not private, or any `chat` or `receiver` field), for another bot, by another account,
 * stale or from the future is refused. A proof opens one logical page of one opening, and only if it is dated no earlier than that opening (60 s
 * of tolerance): the same proof again, in its 5 minutes, only from that same page. Anywhere else it is refused, and so it is once it is burnt
 * (`revokeKey`, `revokeAccount`, `revokeAll`, `burnProof`) or its opening has closed: an opening id is never reopened.
 *
 * Nothing persists: a restart drops every key and opening, and the phone is asked for a fresh proof. Removing an account and putting it back with
 * no call in between does not cut a key: only a call that happens while it is removed does (call `revokeAccount` to cut it at once). No secret,
 * proof or key is ever written to the audit (`audit.ts`) or to an error.
 */

import type { KeyObject } from "node:crypto"

import { sha256hex, newSecret } from "../../apps/owner-opening/stores.js"
import { verifyTelegramProof, type TelegramProofResult } from "../../messaging/telegram-init-data-ed25519.js"
import { createPhoneConnectAudit, type AuditReason, type PhoneConnectAudit } from "./audit.js"
import { readPhoneConnectFromConfig, type PhoneConnectReader, type PhoneConnectSetting } from "./settings.js"

export const PAGE_KEY_TTL_MS = 30 * 60_000
/** A proof may be dated this much before its opening (the clocks of the phone and the host differ), and no more. */
export const PROOF_BEFORE_OPENING_TOLERANCE_MS = 60_000
const MAX_KEYS = 256
const MAX_BINDINGS = 1024
const MAX_OPENINGS = 16
/** Keys one page of one opening may be issued (reloads included). Past it the exchange is refused: a key is never forgotten to make room. */
const MAX_KEYS_PER_PAGE = 64
/** Closed opening ids remembered (a few bytes each). Past it new openings are refused, never an old id forgotten: "never reopened" holds. */
const MAX_CLOSED_IDS = 65_536
const KEY_PREFIX = "pck_"
const OPENING_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
/** The logical page: a random id the page makes for itself, kept for the life of the page and lost with it. */
const PAGE_INSTANCE_RE = /^[A-Za-z0-9_-]{16,64}$/
/** The only chat contexts a private proof may come from. A proof from a group, supergroup, channel or any other value is refused. */
const PRIVATE_CHAT_TYPES = new Set(["private", "sender"])

export type Refusal = AuditReason

export type ExchangeResult =
  | { ok: true; key: string; expiresAtMs: number; openingId: string; telegramUserId: string }
  /** `reason` is for the host and the audit. The phone is told one generic refusal (`publicRefusal`), whatever it is. */
  | { ok: false; reason: Refusal }

export interface PageGrant {
  openingId: string
  telegramUserId: string
  botId: string
  pageInstance: string
  expiresAtMs: number
}

export type CheckResult = ({ ok: true } & PageGrant) | { ok: false; reason: Refusal }

/** What the phone is told of any refusal: the same body whatever the reason (another account, a stale proof, a withdrawn access…). */
export const GENERIC_REFUSAL = Object.freeze({ ok: false as const, error: "refused" as const })
export const publicRefusal = (_result: { ok: false; reason: Refusal }): typeof GENERIC_REFUSAL => GENERIC_REFUSAL

export interface PhoneConnectAccessDeps {
  /** Default: the live configuration. */
  readSetting?: PhoneConnectReader
  /** The wall clock. */
  now?: () => number
  /** A clock that only goes forward (default `performance.now`). An opening ends at 30 minutes on this clock as well as on the wall clock, so setting the wall clock back extends nothing. */
  monotonic?: () => number
  audit?: PhoneConnectAudit
  /** Default: the Ed25519 check against Telegram's production key. */
  verifyProof?: typeof verifyTelegramProof
  /** Test seam, as for owner opening: only code can set it. */
  telegramPublicKey?: KeyObject
}

export interface PhoneConnectAccess {
  /** Registers an opening (the gate's operation id, an opaque string) opened now; its keys die with it, or 30 minutes after, whichever is first. An id that was ever closed is never opened again. */
  openOpening(openingId: string): { ok: true; expiresAtMs: number } | { ok: false }
  /** Closes an opening: every key of it is dead. A proof bound to it stays bound (to a closed opening) until it expires: it opens nothing else. */
  closeOpening(openingId: string): void
  openingLive(openingId: string): boolean
  /** A fresh private proof of the paired account, for one logical page of one live opening, trades for a page key. */
  exchange(input: { openingId: string; pageInstance: string; proof: string; peer?: string }): Promise<ExchangeResult>
  /** At every request. `openingId` is the opening the request belongs to (the one the door serves), never taken from the key's holder. */
  check(key: string, input: { openingId: string; peer?: string }): Promise<CheckResult>
  /** Kills one page key and burns the proof that opened it until it expires. */
  revokeKey(key: string): void
  /** Kills every key of one Telegram account and burns every proof it made until they expire (the host calls it when it withdraws the account). */
  revokeAccount(telegramUserId: string): void
  /** Kills everything and burns every proof seen. */
  revokeAll(): void
  /**
   * Burns a given proof until it expires, whether or not it was ever used here (the door calls it for the proof it sent to the address service).
   * True when the proof can no longer open anything: burnt, or already invalid or expired. False when it could not be told (the setting is off,
   * so the accepted bots are unknown, or the table is full): the caller must treat that as "still usable".
   */
  burnProof(proof: string): Promise<boolean>
}

interface Binding { openingId: string; pageInstance: string; telegramUserId: string; botId: string; expiresAtMs: number; burnt: boolean }
interface KeyRecord extends PageGrant { proofHash: string }
interface Opening { openedAtMs: number; expiresAtMs: number; monoDeadline: number }

export function createPhoneConnectAccess(deps: PhoneConnectAccessDeps = {}): PhoneConnectAccess {
  const now = deps.now ?? Date.now
  const mono = deps.monotonic ?? (() => performance.now())
  const audit = deps.audit ?? createPhoneConnectAudit({ now })
  const verify = deps.verifyProof ?? verifyTelegramProof
  const reader = deps.readSetting ?? readPhoneConnectFromConfig
  const openings = new Map<string, Opening>()
  const closedIds = new Set<string>()
  const keys = new Map<string, KeyRecord>()
  const bindings = new Map<string, Binding>()
  /** The page each key hash was issued to, kept after the key itself is gone (superseded, dropped by a check): revoking it still burns that page's proofs. Never evicted: it ends with its opening, and a page that reloads more than `MAX_KEYS_PER_PAGE` times is refused instead. */
  const pageOfKey = new Map<string, { openingId: string; pageInstance: string; telegramUserId: string }>()

  /** A reader that fails reads as "invalid", which closes every check. */
  const readSetting = async (): Promise<PhoneConnectSetting> => {
    try {
      return await reader()
    } catch {
      return { state: "invalid", reason: "the setting cannot be read" }
    }
  }

  function closeOpeningNow(openingId: string, reason?: Refusal): boolean {
    const had = openings.delete(openingId)
    if (had) {
      closedIds.add(openingId)
    }
    for (const [h, k] of keys) if (k.openingId === openingId) keys.delete(h)
    for (const [h, k] of pageOfKey) if (k.openingId === openingId) pageOfKey.delete(h)
    if (had && reason !== undefined) audit.record({ action: "close", ok: true, reason })
    return had
  }

  const ended = (o: Opening, t: number): boolean => o.expiresAtMs <= t || mono() >= o.monoDeadline

  const sweep = (t: number): void => {
    for (const [id, o] of openings) if (ended(o, t)) closeOpeningNow(id, "expired")
    for (const [h, k] of keys) if (k.expiresAtMs <= t) keys.delete(h)
    for (const [h, b] of bindings) if (b.expiresAtMs <= t) bindings.delete(h)
  }

  const liveOpening = (id: string, t: number): Opening | undefined => {
    const o = openings.get(id)
    if (o === undefined) return undefined
    if (ended(o, t)) {
      closeOpeningNow(id, "expired")
      return undefined
    }
    return o
  }

  function refuse(action: "exchange" | "check", reason: Refusal, ctx: { telegramUserId?: string; peer?: string }): { ok: false; reason: Refusal } {
    audit.record({ action, ok: false, reason, ...(ctx.telegramUserId ? { telegramUserId: ctx.telegramUserId } : {}), ...(ctx.peer ? { peer: ctx.peer } : {}) })
    return { ok: false, reason }
  }

  /** The setting must be on, and still name the account and the bot. Withdrawing either is a refusal at the next call. */
  const withdrawn = (s: PhoneConnectSetting, userId: string, botId: string): Refusal | undefined => {
    if (s.state !== "on") return "switch_off"
    if (!s.telegramBotIds.includes(botId) || !s.telegramIds.includes(userId)) return "access_withdrawn"
    return undefined
  }

  const burn = (hash: string, b: Omit<Binding, "burnt">): boolean => {
    const have = bindings.get(hash)
    if (have !== undefined) {
      have.burnt = true
      return true
    }
    if (bindings.size >= MAX_BINDINGS) return false
    bindings.set(hash, { ...b, burnt: true })
    return true
  }

  return {
    openOpening(openingId) {
      const t = now()
      sweep(t)
      if (typeof openingId !== "string" || !OPENING_ID_RE.test(openingId) || openings.has(openingId) || closedIds.has(openingId) || closedIds.size >= MAX_CLOSED_IDS || openings.size >= MAX_OPENINGS) return { ok: false }
      const expiresAtMs = t + PAGE_KEY_TTL_MS
      openings.set(openingId, { openedAtMs: t, expiresAtMs, monoDeadline: mono() + PAGE_KEY_TTL_MS })
      return { ok: true, expiresAtMs }
    },

    closeOpening(openingId) {
      closeOpeningNow(openingId)
      audit.record({ action: "close", ok: true })
    },

    openingLive(openingId) {
      return liveOpening(openingId, now()) !== undefined
    },

    async exchange(input) {
      const ctx: { telegramUserId?: string; peer?: string } = { ...(input.peer ? { peer: input.peer } : {}) }
      const s = await readSetting()
      const t = now()
      sweep(t)
      if (s.state !== "on") return refuse("exchange", "switch_off", ctx)
      if (typeof input.pageInstance !== "string" || !PAGE_INSTANCE_RE.test(input.pageInstance)) return refuse("exchange", "bad_instance", ctx)
      const opening = typeof input.openingId === "string" ? liveOpening(input.openingId, t) : undefined
      if (opening === undefined) return refuse("exchange", "opening_closed", ctx)

      let proof: TelegramProofResult
      try {
        proof = verify(input.proof, { botIds: s.telegramBotIds, nowMs: t, ...(deps.telegramPublicKey ? { publicKey: deps.telegramPublicKey } : {}) })
      } catch {
        // Whatever the verifier threw may name the proof: it is dropped, not carried.
        return refuse("exchange", "internal_error", ctx)
      }
      if (!proof.ok) return refuse("exchange", proof.error === "stale" ? "stale_proof" : proof.error === "future" ? "future_proof" : "bad_proof", ctx)
      ctx.telegramUserId = proof.userId

      // The proof is signed, so its fields are the ones Telegram stated. Only a context that names no chat opens the page: no button in a group.
      if (!privateContext(input.proof)) return refuse("exchange", "group_chat", ctx)
      if (!s.telegramIds.includes(proof.userId)) return refuse("exchange", "not_owner", ctx)
      if (!s.telegramBotIds.includes(proof.botId)) return refuse("exchange", "bad_proof", ctx)
      // A proof made before this opening belongs to an earlier gesture, not to this one.
      if (proof.authDate * 1000 < opening.openedAtMs - PROOF_BEFORE_OPENING_TOLERANCE_MS) return refuse("exchange", "proof_before_opening", ctx)

      // One proof opens one logical page of one opening, and that page again; never another page, opening, bot or account. A burnt one opens nothing.
      const bound = bindings.get(proof.proofHash)
      if (bound !== undefined) {
        if (bound.burnt) return refuse("exchange", "revoked", ctx)
        if (bound.openingId !== input.openingId || bound.pageInstance !== input.pageInstance || bound.telegramUserId !== proof.userId || bound.botId !== proof.botId) {
          return refuse("exchange", "proof_bound_elsewhere", ctx)
        }
      } else {
        if (bindings.size >= MAX_BINDINGS) return refuse("exchange", "table_full", ctx)
        bindings.set(proof.proofHash, { openingId: input.openingId, pageInstance: input.pageInstance, telegramUserId: proof.userId, botId: proof.botId, expiresAtMs: proof.expiresAtMs, burnt: false })
      }
      // A page that reloads holds one key at a time: its earlier key dies.
      for (const [h, k] of keys) if (k.openingId === input.openingId && k.pageInstance === input.pageInstance) keys.delete(h)
      let issued = 0
      for (const k of pageOfKey.values()) if (k.openingId === input.openingId && k.pageInstance === input.pageInstance) issued += 1
      if (keys.size >= MAX_KEYS || issued >= MAX_KEYS_PER_PAGE) return refuse("exchange", "table_full", ctx)
      const key = newSecret(KEY_PREFIX)
      const keyHash = sha256hex(key)
      pageOfKey.set(keyHash, { openingId: input.openingId, pageInstance: input.pageInstance, telegramUserId: proof.userId })
      keys.set(keyHash, { openingId: input.openingId, telegramUserId: proof.userId, botId: proof.botId, pageInstance: input.pageInstance, expiresAtMs: opening.expiresAtMs, proofHash: proof.proofHash })
      audit.record({ action: "exchange", ok: true, telegramUserId: proof.userId, ...(input.peer ? { peer: input.peer } : {}) })
      return { ok: true, key, expiresAtMs: opening.expiresAtMs, openingId: input.openingId, telegramUserId: proof.userId }
    },

    async check(key, input) {
      const ctx: { telegramUserId?: string; peer?: string } = { ...(input?.peer ? { peer: input.peer } : {}) }
      // The setting is read before the lookup and everything after is synchronous: no gap in which a withdrawal could be missed.
      const s = await readSetting()
      const t = now()
      sweep(t)
      const hash = typeof key === "string" && key.startsWith(KEY_PREFIX) ? sha256hex(key) : undefined
      const rec = hash === undefined ? undefined : keys.get(hash)
      if (hash === undefined || rec === undefined || rec.expiresAtMs <= t) return refuse("check", "key_unknown_or_expired", ctx)
      ctx.telegramUserId = rec.telegramUserId
      if (typeof input?.openingId !== "string" || input.openingId !== rec.openingId || liveOpening(rec.openingId, t) === undefined) {
        keys.delete(hash)
        return refuse("check", "opening_closed", ctx)
      }
      const why = withdrawn(s, rec.telegramUserId, rec.botId)
      if (why !== undefined) {
        keys.delete(hash)
        return refuse("check", why, ctx)
      }
      const { proofHash: _proofHash, ...grant } = rec
      return { ok: true, ...grant }
    },

    revokeKey(key) {
      const hash = typeof key === "string" ? sha256hex(key) : undefined
      const rec = hash === undefined ? undefined : pageOfKey.get(hash)
      if (hash !== undefined) keys.delete(hash)
      // Any key of that page of that opening dies with it, the current one included, even when an older key of the page was the one presented.
      if (rec !== undefined) for (const [h, k] of keys) if (k.openingId === rec.openingId && k.pageInstance === rec.pageInstance) keys.delete(h)
      // Every proof that opened this page of this opening is burnt, not only the last one (a reloaded page may have used several): each stays dead until it expires.
      // The page is found from the key's hash even when the key itself is already gone.
      if (rec !== undefined) for (const b of bindings.values()) if (b.openingId === rec.openingId && b.pageInstance === rec.pageInstance) b.burnt = true
      audit.record({ action: "revoke", ok: true, ...(rec !== undefined ? { telegramUserId: rec.telegramUserId } : {}) })
    },

    revokeAccount(telegramUserId) {
      for (const [h, k] of keys) if (k.telegramUserId === telegramUserId) keys.delete(h)
      for (const b of bindings.values()) if (b.telegramUserId === telegramUserId) b.burnt = true
      audit.record({ action: "revoke", ok: true, ...(/^\d{1,20}$/.test(telegramUserId) ? { telegramUserId } : {}) })
    },

    revokeAll() {
      keys.clear()
      for (const b of bindings.values()) b.burnt = true
      for (const id of [...openings.keys()]) closeOpeningNow(id)
      audit.record({ action: "revoke", ok: true })
    },

    async burnProof(proof) {
      const s = await readSetting()
      if (s.state !== "on") return false
      const t = now()
      sweep(t)
      const check = (nowMs: number): TelegramProofResult | undefined => {
        try {
          return verify(proof, { botIds: s.telegramBotIds, nowMs, ...(deps.telegramPublicKey ? { publicKey: deps.telegramPublicKey } : {}) })
        } catch {
          return undefined
        }
      }
      let r = check(t)
      // A proof dated a little ahead of the host's clock is not usable yet but will be: it is burnt too.
      if (r !== undefined && !r.ok && r.error === "future") r = check(t + 2 * 60_000)
      if (r === undefined) return false
      // Invalid, forged or expired: it opens nothing, now or later.
      if (!r.ok) return r.error !== "future"
      const done = burn(r.proofHash, { openingId: "", pageInstance: "", telegramUserId: r.userId, botId: r.botId, expiresAtMs: r.expiresAtMs })
      audit.record({ action: "revoke", ok: done, telegramUserId: r.userId, ...(done ? {} : { reason: "table_full" as const }) })
      return done
    },
  }
}

/** True when the signed proof names no chat: no `chat`, no `receiver`, and a `chat_type` (if any) that is private. */
function privateContext(initData: string): boolean {
  const params = new URLSearchParams(initData)
  if (params.has("chat") || params.has("receiver")) return false
  const chatType = params.get("chat_type")
  return chatType === null || PRIVATE_CHAT_TYPES.has(chatType)
}
