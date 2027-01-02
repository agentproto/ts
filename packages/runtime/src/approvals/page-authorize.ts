/**
 * The one exchange a page opened from a card may make, in the order it must happen.
 *
 * The proof is verified against the bot that actually sent THIS card, named by the receipt the daemon wrote at send time, never
 * against a bot the opener names. Being provable is not being the person the card reached, though: anyone the channel vouches for who speaks
 * to that bot can prove an identity, so the allowances a legitimate opener needs are spent only once the exchange has ACCEPTED
 * the identity, and an attempt that gets nowhere is charged to an allowance of its own. That is what keeps a stranger from
 * closing the answer of the person the card went to.
 *
 * The act is never returned by a refusal: a page that cannot prove who opened it learns nothing about the request, not even
 * whether it exists. Outward, every refusal below is one code and one sentence; the precise reason stays in the local log.
 *
 * The act the page will display is the record's act as it stands at the moment the proof was accepted, and the session is
 * bound to that hash. A later exchange that names another hash is refused (the request moved since it was rendered), and the
 * decision itself still has to name the hash it displayed.
 *
 * Pure: no I/O, no clock. The caller passes the brake, the record, the receipt and the verifier.
 */

import { pageIdentityRefusal } from "./page-identity.js"
import type { PageAttempts } from "./page-attempts.js"
import { pageSessionBinding } from "./page-session-binding.js"

/** What every refusal looks like from outside: one code, one sentence, and nothing about the request. */
export const PAGE_REFUSAL = { status: 403, error: "page_unavailable", message: "This request cannot be opened here." } as const

/** What a spent allowance looks like: its own answer, so a page can tell "later" from "never". */
export const PAGE_TOO_MANY = { status: 429, error: "too_many_attempts", message: "Too many attempts. Try again in a moment." } as const

/** Why an exchange was refused. Local only: logged, never sent. */
export type PageAuthReason =
  /** The page named no request. */
  | "no_request"
  /** The daemon does not hold this request (gone, or never here). */
  | "request_unknown"
  /** The request is over: decided, expired, cancelled. */
  | "not_pending"
  /** No receipt: which bot sent the card, and to whom, is unknown, so nobody may act on it here. */
  | "receipt_changed"
  /** The bot credential of the receipt no longer resolves to the bot that sent the card. */
  | "another_bot_now"
  /** The opener's proof did not verify against the card's bot. */
  | "identity_unproven"
  /** The opener proved an identity, but not the one the card went to, or not one of the owner's humans. */
  | "identity_refused"
  /** The daemon holds no act for this request: there is nothing a page could have shown. */
  | "act_unknown"
  /** The page displayed an act that is no longer the request's. */
  | "act_changed"
  /** Repeated failures: the allowance for attempts that prove nothing is spent. */
  | "too_many_unproven"
  /** This request's allowance is spent, counted for the identity the page proved and the exchange accepted. */
  | "too_many_for_this_request"
  /** This identity's allowance is spent (counted only once the identity is proven). */
  | "too_many_for_you"

export interface PageReceipt {
  botId: string
  chatId: string
  alias: string
}

export interface PageAuthInput {
  /** The route's brake, shared by every exchange. */
  attempts: PageAttempts
  /** The request the page asks for, as it names it. */
  askedApprovalId: string | undefined
  /** The request as the daemon holds it right now. */
  approval: { id: string; status: string; payloadHash: string } | undefined
  /** What the daemon wrote when it posted the card. Absent: the card left no receipt. */
  receipt: PageReceipt | undefined
  /** The bot that the receipt's credential alias resolves to today. Absent: the alias resolves nothing. */
  resolvedBotId: string | undefined
  /** Verifies the opener's proof against the bot of that receipt. Called only once the brake and the receipt allow it. */
  verify: (receipt: PageReceipt) => Promise<{ ok: true; identityId: string } | { ok: false }>
  /** The owner's own identity list. */
  ownerIds: readonly string[]
  /** The hash of the act the page says it displayed. Absent on the exchange that opens the page. */
  viewedPayloadHash?: string | undefined
}

export type PageAuthResult =
  | {
      ok: true
      /** What the session may claim; the decision has to name the hash it displayed. */
      claims: { approvalId: string; identityId: string; viewedPayloadHash: string }
      /** The act to render, and the hash it belongs to. Returned on success only. */
      act: { approvalId: string; payloadHash: string }
    }
  | { ok: false; reason: PageAuthReason; status: number }

/** The person a private chat belongs to. A group (a negative id) belongs to no one, and names nobody. */
const privateChatHolder = (chatId: string | undefined): string | undefined => {
  const id = cleaned(chatId)
  return id !== undefined && /^\d{1,20}$/.test(id) ? id : undefined
}

const cleaned = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed === "" ? undefined : trimmed
}

/**
 * An attempt that got nowhere: refused as one, charged to an allowance of its own — never to the one the card's human answers
 * this request with, which is why a stranger's patience cannot close their page.
 */
function refusedAttempt(input: PageAuthInput, asked: string | undefined, reason: PageAuthReason): PageAuthResult {
  const spent = input.attempts.afterFailedProof(asked)
  return spent === undefined ? { ok: false, reason, status: PAGE_REFUSAL.status } : { ok: false, reason: spent, status: PAGE_TOO_MANY.status }
}

export async function authorizePageExchange(input: PageAuthInput): Promise<PageAuthResult> {
  const asked = cleaned(input.askedApprovalId)
  if (asked === undefined) return { ok: false, reason: "no_request", status: PAGE_REFUSAL.status }
  const approval = input.approval
  if (approval === undefined || approval.id !== asked) return { ok: false, reason: "request_unknown", status: PAGE_REFUSAL.status }
  if (approval.status !== "pending") return { ok: false, reason: "not_pending", status: PAGE_REFUSAL.status }
  const receipt = input.receipt
  const botId = cleaned(receipt?.botId)
  const alias = cleaned(receipt?.alias)
  // Half a receipt, or none: nobody is named, and the exchange cannot prove who opened it.
  if (receipt === undefined || botId === undefined || alias === undefined) return { ok: false, reason: "receipt_changed", status: PAGE_REFUSAL.status }
  // Which human the card reached is the conversation it went to, and only a private conversation names one: a card posted in a
  // group or a channel was sent to that group, not to a person. That is a receipt that cannot name anybody, so it is refused
  // here — before any identity is compared, and said as a receipt problem rather than as a wrong human.
  const holder = privateChatHolder(receipt.chatId)
  if (holder === undefined) return { ok: false, reason: "receipt_changed", status: PAGE_REFUSAL.status }
  // The alias must still be the bot that sent the card: another bot there is another sender, not this one.
  if (cleaned(input.resolvedBotId) !== botId) return { ok: false, reason: "another_bot_now", status: PAGE_REFUSAL.status }

  const proven = await input.verify(receipt)
  if (!proven.ok) return refusedAttempt(input, asked, "identity_unproven")
  const identityId = cleaned(proven.identityId)
  if (identityId === undefined) return refusedAttempt(input, asked, "identity_unproven")

  // Who opened the page is judged before any allowance is spent: a proof says this identity is real, not that it is the human
  // this card reached, and only the human it did may spend the answer to it.
  if (pageIdentityRefusal({ verifiedIdentityId: identityId, receipt: { ...(holder ? { identityId: holder } : {}) }, ownerIds: input.ownerIds }) !== undefined) {
    return refusedAttempt(input, asked, "identity_refused")
  }

  // This request's allowance and this identity's, now that the exchange accepted the identity they belong to.
  const spent = input.attempts.afterProof(identityId, asked)
  if (spent !== undefined) return { ok: false, reason: spent, status: PAGE_TOO_MANY.status }

  // The act it may see and decide is the one the daemon holds now; a page that names another one showed something else.
  const binding = pageSessionBinding({
    claimedApprovalId: asked,
    askedApprovalId: asked,
    viewedPayloadHash: cleaned(input.viewedPayloadHash) ?? approval.payloadHash,
    approval,
  })
  if (!binding.ok) {
    // An act the daemon does not hold at all is said as such locally; outward it is the same refusal as a moved act.
    return { ok: false, reason: binding.reason === "act_unknown" ? "act_unknown" : "act_changed", status: PAGE_REFUSAL.status }
  }

  return {
    ok: true,
    claims: { approvalId: asked, identityId, viewedPayloadHash: binding.claims.viewedPayloadHash },
    act: { approvalId: asked, payloadHash: binding.claims.viewedPayloadHash },
  }
}
