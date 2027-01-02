/**
 * Who may open the approval page's session for one card, and why not, when not.
 *
 * Two facts are required, and neither is enough alone: the identity must be the one the card was SENT to — read from the
 * receipt the daemon wrote when it posted that card, never from what the opener claims — and it must still be one of the
 * owner's humans today (`approvals.humanTelegramIds`). A card whose send left no receipt is refused, not guessed at: an
 * identity record that was never written is not an identity anybody proved.
 *
 * `approvals.permissionTelegramUserIds` deliberately plays no part: it says who may answer a parked tool permission in the
 * chat, which is a different question from who the owner let into the approval page.
 *
 * Pure: the caller hands in the verified identity (it has already checked `initData` against the bot that sent this card), the
 * receipt, and today's list. Nothing here reads config, mints or writes.
 */

/** Why this identity may not open the page for this card. Each one is logged locally; outward, they are one refusal. */
export type PageIdentityRefusal =
  /** The opener proved no Telegram identity at all. */
  | "no_verified_identity"
  /** The card's send left no receipt: which human it went to is unknown, so no one may act on it here. */
  | "no_receipt"
  /** The opener proved an identity, but not the one this card was sent to. */
  | "not_the_receipt_holder"
  /** The receipt's human is no longer among the owner's humans. */
  | "not_owner"

export interface PageIdentityInput {
  /** The identity the exchange verified from `initData`, against the bot that sent this card. */
  verifiedTelegramUserId: string | undefined
  /** What the daemon recorded when it posted this card: the human it went to. */
  receipt: { telegramUserId?: string } | undefined
  /** `approvals.humanTelegramIds`, as it stands now. */
  ownerIds: readonly string[]
}

const cleaned = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed === "" ? undefined : trimmed
}

/** `undefined` when this identity may open the page for this card, otherwise the one reason it may not. */
export function pageIdentityRefusal(input: PageIdentityInput): PageIdentityRefusal | undefined {
  const proven = cleaned(input.verifiedTelegramUserId)
  if (proven === undefined) return "no_verified_identity"
  const receipt = cleaned(input.receipt?.telegramUserId)
  if (receipt === undefined) return "no_receipt"
  if (proven !== receipt) return "not_the_receipt_holder"
  // Compared as given: the list holds what the owner wrote, and a receipt that still matches it by value is not enough if the
  // owner removed them.
  if (!input.ownerIds.some(id => cleaned(id) === proven)) return "not_owner"
  return undefined
}
