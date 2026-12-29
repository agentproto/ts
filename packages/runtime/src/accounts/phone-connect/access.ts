/**
 * Owner access to the phone connection page, as pure interfaces: no route, no page, no listener. The door that serves it comes later and
 * calls these; nothing here imports the gate, the address or the listener.
 *
 * The chain, each link bound to the one before:
 *
 *   private Telegram proof (Ed25519, 5 min, at most 60 s ahead; `messaging/telegram-init-data-ed25519.ts`, the same check owner opening uses)
 *     -> `exchange`: one single-use code, 60 s, bound to bot, owner, opening and the logical page
 *     -> `redeem`:   a page key, in memory only, until the opening closes and at most 30 minutes after it opened
 *     -> `check`:    at every request; the setting is read again each time, so withdrawing the account acts on the next call.
 *
 * The identity is the Telegram account of the private pairing (`accounts.phoneConnect.telegramIds`), never something typed. A proof made in a
 * group, channel or inline context, for another bot, by another account, stale or from the future is refused. A proof opens one logical page
 * of one opening: the same proof again, in its 5 minutes, only from that same page; anywhere else it is refused.
 *
 * Nothing persists: a restart drops every code, key and opening, and the phone is asked for a fresh proof. No secret, proof or key is ever
 * written to the audit (`audit.ts`) or to an error.
 */

import type { KeyObject } from "node:crypto"

import { sha256hex, newSecret } from "../../apps/owner-opening/stores.js"
import { verifyTelegramProof, type TelegramProofResult } from "../../messaging/telegram-init-data-ed25519.js"
import { createPhoneConnectAudit, type AuditReason, type PhoneConnectAudit } from "./audit.js"
import { readPhoneConnectFromConfig, type PhoneConnectReader, type PhoneConnectSetting } from "./settings.js"

export const EXCHANGE_CODE_TTL_MS = 60_000
export const PAGE_KEY_TTL_MS = 30 * 60_000
const MAX_CODES = 256
const MAX_KEYS = 256
const MAX_BINDINGS = 1024
const MAX_OPENINGS = 16
const CODE_PREFIX = "pcx_"
const KEY_PREFIX = "pck_"
const OPENING_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
/** The logical page: a random id the page makes for itself, kept for the life of the page and lost with it. */
const PAGE_INSTANCE_RE = /^[A-Za-z0-9_-]{16,64}$/
/** The only chat contexts a private proof may come from. A proof from a group, supergroup, channel or any other value is refused. */
const PRIVATE_CHAT_TYPES = new Set(["private", "sender"])

export type Refusal = AuditReason

export type ExchangeResult =
  | { ok: true; code: string; codeExpiresAtMs: number }
  /** `reason` is for the host and the audit. The phone is told one generic refusal, whatever it is. */
  | { ok: false; reason: Refusal }

export type RedeemResult =
  | { ok: true; key: string; expiresAtMs: number; openingId: string; telegramUserId: string }
  | { ok: false; reason: Refusal }

export interface PageGrant {
  openingId: string
  telegramUserId: string
  botId: string
  pageInstance: string
  expiresAtMs: number
}

export type CheckResult = ({ ok: true } & PageGrant) | { ok: false; reason: Refusal }

export interface PhoneConnectAccessDeps {
  /** Default: the live configuration. */
  readSetting?: PhoneConnectReader
  now?: () => number
  audit?: PhoneConnectAudit
  /** Default: the Ed25519 check against Telegram's production key. */
  verifyProof?: typeof verifyTelegramProof
  /** Test seam, as for owner opening: only code can set it. */
  telegramPublicKey?: KeyObject
}

export interface PhoneConnectAccess {
  /** Registers an opening (the gate's operation id, an opaque string) opened now; its keys die with it, or 30 minutes after, whichever is first. */
  openOpening(openingId: string): { ok: true; expiresAtMs: number } | { ok: false }
  /** Closes an opening: every code and key of it is dead. A proof bound to it stays bound (to a closed opening) until it expires: it opens nothing else. */
  closeOpening(openingId: string): void
  openingLive(openingId: string): boolean
  exchange(input: { openingId: string; pageInstance: string; proof: string; peer?: string }): Promise<ExchangeResult>
  redeem(input: { code: string; peer?: string }): Promise<RedeemResult>
  check(key: string, input?: { openingId?: string; peer?: string }): Promise<CheckResult>
  /** Kills one page key. */
  revokeKey(key: string): void
  /** Kills every code and key of one Telegram account (the host calls it when it withdraws the account). */
  revokeAccount(telegramUserId: string): void
  /** Kills everything. */
  revokeAll(): void
}

interface CodeRecord extends PageGrant { proofHash: string }
interface Binding { openingId: string; pageInstance: string; telegramUserId: string; botId: string; expiresAtMs: number }

export function createPhoneConnectAccess(deps: PhoneConnectAccessDeps = {}): PhoneConnectAccess {
  const now = deps.now ?? Date.now
  const audit = deps.audit ?? createPhoneConnectAudit({ now })
  const verify = deps.verifyProof ?? verifyTelegramProof
  const reader = deps.readSetting ?? readPhoneConnectFromConfig
  const openings = new Map<string, { expiresAtMs: number }>()
  const codes = new Map<string, CodeRecord>()
  const keys = new Map<string, PageGrant>()
  const bindings = new Map<string, Binding>()

  /** A reader that fails reads as "invalid", which closes every check. */
  const readSetting = async (): Promise<PhoneConnectSetting> => {
    try {
      return await reader()
    } catch {
      return { state: "invalid", reason: "the setting cannot be read" }
    }
  }

  function closeOpeningNow(openingId: string): void {
    openings.delete(openingId)
    for (const [h, c] of codes) if (c.openingId === openingId) codes.delete(h)
    for (const [h, k] of keys) if (k.openingId === openingId) keys.delete(h)
    // The proofs bound to it stay bound until they expire: a closed opening does not free its proof for another one.
  }

  const sweep = (t: number): void => {
    for (const [id, o] of openings) if (o.expiresAtMs <= t) closeOpeningNow(id)
    for (const [h, c] of codes) if (c.expiresAtMs <= t) codes.delete(h)
    for (const [h, k] of keys) if (k.expiresAtMs <= t) keys.delete(h)
    for (const [h, b] of bindings) if (b.expiresAtMs <= t) bindings.delete(h)
  }

  const liveOpening = (id: string, t: number): boolean => {
    const o = openings.get(id)
    if (o === undefined) return false
    if (o.expiresAtMs <= t) {
      closeOpeningNow(id)
      return false
    }
    return true
  }

  function refuse(action: "exchange" | "redeem" | "check", reason: Refusal, ctx: { telegramUserId?: string; peer?: string }): { ok: false; reason: Refusal } {
    audit.record({ action, ok: false, reason, ...(ctx.telegramUserId ? { telegramUserId: ctx.telegramUserId } : {}), ...(ctx.peer ? { peer: ctx.peer } : {}) })
    return { ok: false, reason }
  }

  /** The setting must be on, and still name the account and the bot. Withdrawing either is a refusal at the next call. */
  const withdrawn = (s: PhoneConnectSetting, userId: string, botId: string): Refusal | undefined => {
    if (s.state !== "on") return "switch_off"
    if (!s.telegramBotIds.includes(botId) || !s.telegramIds.includes(userId)) return "access_withdrawn"
    return undefined
  }

  return {
    openOpening(openingId) {
      const t = now()
      sweep(t)
      if (typeof openingId !== "string" || !OPENING_ID_RE.test(openingId) || openings.has(openingId) || openings.size >= MAX_OPENINGS) return { ok: false }
      const expiresAtMs = t + PAGE_KEY_TTL_MS
      openings.set(openingId, { expiresAtMs })
      return { ok: true, expiresAtMs }
    },

    closeOpening(openingId) {
      closeOpeningNow(openingId)
      audit.record({ action: "close", ok: true })
    },

    openingLive(openingId) {
      return liveOpening(openingId, now())
    },

    async exchange(input) {
      const ctx: { telegramUserId?: string; peer?: string } = { ...(input.peer ? { peer: input.peer } : {}) }
      const s = await readSetting()
      const t = now()
      sweep(t)
      if (s.state !== "on") return refuse("exchange", "switch_off", ctx)
      if (typeof input.pageInstance !== "string" || !PAGE_INSTANCE_RE.test(input.pageInstance)) return refuse("exchange", "bad_instance", ctx)
      if (typeof input.openingId !== "string" || !liveOpening(input.openingId, t)) return refuse("exchange", "opening_closed", ctx)

      let proof: TelegramProofResult
      try {
        proof = verify(input.proof, { botIds: s.telegramBotIds, nowMs: t, ...(deps.telegramPublicKey ? { publicKey: deps.telegramPublicKey } : {}) })
      } catch {
        // Whatever the verifier threw may name the proof: it is dropped, not carried.
        return refuse("exchange", "internal_error", ctx)
      }
      if (!proof.ok) return refuse("exchange", proof.error === "stale" ? "stale_proof" : proof.error === "future" ? "future_proof" : "bad_proof", ctx)
      ctx.telegramUserId = proof.userId

      // The proof is signed, so its `chat_type` is the one Telegram stated. A group, channel or other context never opens the page: no button there.
      const chatType = chatTypeOf(input.proof)
      if (chatType !== undefined && !PRIVATE_CHAT_TYPES.has(chatType)) return refuse("exchange", "group_chat", ctx)
      if (!s.telegramIds.includes(proof.userId)) return refuse("exchange", "not_owner", ctx)
      if (!s.telegramBotIds.includes(proof.botId)) return refuse("exchange", "bad_proof", ctx)

      // One proof opens one logical page of one opening, and that page again; never another page, opening, bot or account.
      const bound = bindings.get(proof.proofHash)
      if (bound !== undefined) {
        if (bound.openingId !== input.openingId || bound.pageInstance !== input.pageInstance || bound.telegramUserId !== proof.userId || bound.botId !== proof.botId) {
          return refuse("exchange", "proof_bound_elsewhere", ctx)
        }
      } else {
        if (bindings.size >= MAX_BINDINGS) return refuse("exchange", "table_full", ctx)
        bindings.set(proof.proofHash, { openingId: input.openingId, pageInstance: input.pageInstance, telegramUserId: proof.userId, botId: proof.botId, expiresAtMs: proof.expiresAtMs })
      }
      if (codes.size >= MAX_CODES) return refuse("exchange", "table_full", ctx)
      const code = newSecret(CODE_PREFIX)
      const opening = openings.get(input.openingId)!
      const codeExpiresAtMs = Math.min(t + EXCHANGE_CODE_TTL_MS, proof.expiresAtMs, opening.expiresAtMs)
      codes.set(sha256hex(code), {
        openingId: input.openingId, telegramUserId: proof.userId, botId: proof.botId, pageInstance: input.pageInstance,
        expiresAtMs: codeExpiresAtMs, proofHash: proof.proofHash,
      })
      audit.record({ action: "exchange", ok: true, telegramUserId: proof.userId, ...(input.peer ? { peer: input.peer } : {}) })
      return { ok: true, code, codeExpiresAtMs }
    },

    async redeem(input) {
      const ctx: { telegramUserId?: string; peer?: string } = { ...(input.peer ? { peer: input.peer } : {}) }
      const s = await readSetting()
      const t = now()
      sweep(t)
      // Single use: taken out whether or not it is then accepted.
      const hash = typeof input.code === "string" && input.code.startsWith(CODE_PREFIX) ? sha256hex(input.code) : undefined
      const rec = hash === undefined ? undefined : codes.get(hash)
      if (hash !== undefined) codes.delete(hash)
      if (rec === undefined || rec.expiresAtMs <= t) return refuse("redeem", "code_unknown_or_used_or_expired", ctx)
      ctx.telegramUserId = rec.telegramUserId
      const why = withdrawn(s, rec.telegramUserId, rec.botId)
      if (why !== undefined) return refuse("redeem", why, ctx)
      const opening = openings.get(rec.openingId)
      if (opening === undefined || !liveOpening(rec.openingId, t)) return refuse("redeem", "opening_closed", ctx)
      // A page that reloads holds one key at a time: its earlier key dies.
      for (const [h, k] of keys) if (k.openingId === rec.openingId && k.pageInstance === rec.pageInstance) keys.delete(h)
      if (keys.size >= MAX_KEYS) return refuse("redeem", "table_full", ctx)
      const key = newSecret(KEY_PREFIX)
      const { proofHash: _proofHash, ...grant } = rec
      const expiresAtMs = opening.expiresAtMs
      keys.set(sha256hex(key), { ...grant, expiresAtMs })
      audit.record({ action: "redeem", ok: true, telegramUserId: rec.telegramUserId, ...(input.peer ? { peer: input.peer } : {}) })
      return { ok: true, key, expiresAtMs, openingId: rec.openingId, telegramUserId: rec.telegramUserId }
    },

    async check(key, input = {}) {
      const ctx: { telegramUserId?: string; peer?: string } = { ...(input.peer ? { peer: input.peer } : {}) }
      // The setting is read before the lookup and everything after is synchronous: no gap in which a withdrawal could be missed.
      const s = await readSetting()
      const t = now()
      sweep(t)
      const hash = typeof key === "string" && key.startsWith(KEY_PREFIX) ? sha256hex(key) : undefined
      const rec = hash === undefined ? undefined : keys.get(hash)
      if (hash === undefined || rec === undefined || rec.expiresAtMs <= t) return refuse("check", "key_unknown_or_expired", ctx)
      ctx.telegramUserId = rec.telegramUserId
      if (!liveOpening(rec.openingId, t) || (input.openingId !== undefined && input.openingId !== rec.openingId)) {
        keys.delete(hash)
        return refuse("check", "opening_closed", ctx)
      }
      const why = withdrawn(s, rec.telegramUserId, rec.botId)
      if (why !== undefined) {
        keys.delete(hash)
        return refuse("check", why, ctx)
      }
      return { ok: true, ...rec }
    },

    revokeKey(key) {
      if (typeof key === "string") keys.delete(sha256hex(key))
      audit.record({ action: "revoke", ok: true })
    },

    revokeAccount(telegramUserId) {
      for (const [h, c] of codes) if (c.telegramUserId === telegramUserId) codes.delete(h)
      for (const [h, k] of keys) if (k.telegramUserId === telegramUserId) keys.delete(h)
      audit.record({ action: "revoke", ok: true, ...(/^\d{1,20}$/.test(telegramUserId) ? { telegramUserId } : {}) })
    },

    revokeAll() {
      codes.clear()
      keys.clear()
      openings.clear()
      audit.record({ action: "revoke", ok: true })
    },
  }
}

/** The signed `chat_type` of a proof that already verified, or undefined when it carries none. */
function chatTypeOf(initData: string): string | undefined {
  return new URLSearchParams(initData).get("chat_type") ?? undefined
}
