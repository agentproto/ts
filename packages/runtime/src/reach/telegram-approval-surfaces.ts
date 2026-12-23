/**
 * The Telegram contribution to the approval registry: which channels,
 * surfaces and bridge route the configured Telegram keys switch on. It lives
 * with the REACH host code, not in `approvals/`, so the engine names no
 * vendor. Behaviour is unchanged from when `approvals/surfaces.ts` held it.
 */

import { APPROVAL_CHANNEL as TELEGRAM_CHANNEL } from "@agentproto/reach-telegram"
import { ownerProofFromHumans } from "../approvals/owner-proof.js"
import type { OwnerProof } from "../approvals/request-intake/owner.js"

import type { ApprovalsConfig } from "../config/config.js"
import { telegramBotCredsReadableSync } from "../messaging/telegram-bot-creds.js"
import { NATIVE_ACTIONS_FORM, WEBVIEW_FORM, type ApprovalSurfaceRegistration } from "../approvals/registry.js"
import type { ApprovalSurfaceContribution, ApprovalSurfaceContributor } from "../approvals/surfaces.js"

const FACTS_KEY = "reach-telegram"

export interface TelegramApprovalFacts {
  /** Digits-only owner ids allowed to decide through an approval link. */
  humanTelegramIds: string[]
  /** Native approval cards are configured (chat, users and the flag). */
  telegramCardsOn: boolean
  /** The Telegram user ids whose tap on a native card is accepted (`approvals.permissionTelegramUserIds`). */
  cardUserIds: string[]
  /** The approval page is configured (`approvals.uiBaseUrl`), where a verified approval link can answer. */
  pageOn: boolean
  /** The alias of the bot whose stored token verifies a link answer (`approvals.permissionTelegramAlias`). */
  botAlias: string
}

function cardsEnabled(config?: ApprovalsConfig): boolean {
  return config?.telegramApprovalCards === true &&
    !!config.permissionTelegramChatId &&
    (config.permissionTelegramUserIds?.length ?? 0) > 0
}

export const telegramApprovalSurfaces: ApprovalSurfaceContributor = (config): ApprovalSurfaceContribution => {
  const native = cardsEnabled(config)
  const humanTelegramIds = (config?.humanTelegramIds ?? []).filter(id => typeof id === "string" && /^\d+$/.test(id))
  const link = humanTelegramIds.length > 0
  const secret = config?.telegramBotSecret
  const facts: TelegramApprovalFacts = {
    humanTelegramIds,
    telegramCardsOn: native,
    cardUserIds: native ? [...(config?.permissionTelegramUserIds ?? [])].map(String) : [],
    pageOn: typeof config?.uiBaseUrl === "string" && config.uiBaseUrl.length > 0,
    botAlias: config?.permissionTelegramAlias ?? "default",
  }
  const base = { reservedChannels: [TELEGRAM_CHANNEL], facts: { [FACTS_KEY]: facts } }
  if (!(native || link || secret)) return base

  const surfaces: ApprovalSurfaceRegistration[] = []
  if (native || secret) {
    surfaces.push({
      channel: TELEGRAM_CHANNEL,
      form: NATIVE_ACTIONS_FORM,
      proof: native ? "messaging_identity" : "trusted_bridge",
      ...(native && secret ? { alternativeProofs: ["trusted_bridge"] } : {}),
    })
  }
  if (link) surfaces.push({ channel: TELEGRAM_CHANNEL, form: WEBVIEW_FORM, proof: "link_token" })
  return {
    ...base,
    channels: [{ id: TELEGRAM_CHANNEL, proof: "messaging_identity" }],
    surfaces,
    ...(secret ? { bridgeRoutes: [{ channel: TELEGRAM_CHANNEL, secret }] } : {}),
  }
}

export function telegramApprovalFacts(facts: Record<string, unknown>): TelegramApprovalFacts {
  return (facts[FACTS_KEY] as TelegramApprovalFacts | undefined) ?? { humanTelegramIds: [], telegramCardsOn: false, cardUserIds: [], pageOn: false, botAlias: "default" }
}

const OWNER_HINT =
  "Declare exactly one human in approvals.humanTelegramIds, and let that human answer: list the same id in approvals.permissionTelegramUserIds (with the Telegram approval cards on) to answer on the card, or set approvals.uiBaseUrl so the verified approval link can answer (the link also needs the stored Telegram bot token, set with telegram_bot_token_set)."

/** The trust the approvals engine is built with: the one-time-ticket channel, and the owner when the
 *  configuration declares exactly one human (`approvals.humanTelegramIds`) who can really answer on that
 *  channel: a tap on a native card (the id is also in `approvals.permissionTelegramUserIds`, else every tap of
 *  theirs is refused), or the verified approval link (the page, `approvals.uiBaseUrl`, is configured). */
export function approvalTrustOptions(wiring: {
  ticketChannel?: string | undefined
  facts: Record<string, unknown>
  /** Whether the stored bot token of an alias can be read; tests pass their own. Default: the credential file exists. */
  botTokenReadable?: (alias: string) => boolean
}): {
  ticketChannel?: string
  owner?: OwnerProof
  ownerHint: string
} {
  const facts = telegramApprovalFacts(wiring.facts)
  const proof = ownerProofFromHumans(facts.humanTelegramIds, TELEGRAM_CHANNEL)
  const [only] = facts.humanTelegramIds
  const canAnswer = only !== undefined && ((facts.telegramCardsOn && facts.cardUserIds.includes(only)) || (facts.pageOn && (wiring.botTokenReadable ?? telegramBotCredsReadableSync)(facts.botAlias)))
  const owner = canAnswer ? proof : undefined
  return {
    ...(wiring.ticketChannel ? { ticketChannel: wiring.ticketChannel } : {}),
    ...(owner ? { owner } : {}),
    ownerHint: OWNER_HINT,
  }
}
