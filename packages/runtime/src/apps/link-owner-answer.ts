/**
 * May the holder of an app link session answer a permission request as the
 * owner? The one place that decides it, so an access registry can replace it.
 *
 * Yes only when the daemon verified the Telegram account itself and that
 * account is one of `approvals.humanTelegramIds`: through the approval bot or a
 * bot of `approvals.linkAnswerBots` (`authBot`, stamped at the link exchange,
 * since whoever mints a link chooses the bot that verifies it), or through the
 * owner opening (`ownerKeyBound`). Which request may be answered is not decided here: the
 * link's ownership check limits it to the link's own session.
 */
import { runAsLinkOwner, runWithRefusalNote } from "../operator-proof/decision.js"

export interface LinkOwnerFacts {
  /** `approvals.humanTelegramIds`. */
  telegramIds: readonly string[]
  /** The bots that may verify a link answer: the approval bot, then `approvals.linkAnswerBots`. */
  botAliases: readonly string[]
}

/** `"wrong_bot"`: the account is the owner's, the bot that verified it is not one allowed to answer. */
export function linkOwnerVerdict(claims: Readonly<Record<string, string>>, owner: LinkOwnerFacts | undefined): "owner" | "wrong_bot" | "no" {
  const who = claims.telegramUserId
  if (owner === undefined || who === undefined || !owner.telegramIds.includes(who)) return "no"
  return claims.ownerKeyBound === "1" || (claims.authBot !== undefined && owner.botAliases.includes(claims.authBot)) ? "owner" : "wrong_bot"
}

// Said to the owner and to the log: the setting's name, never the bot or the account.
const WRONG_BOT = "This link was opened through a bot that is not allowed to answer; the owner can allow it in approvals.linkAnswerBots."

/**
 * Run a scoped link's tool call, as the owner's own answer when it is a
 * permission answer of a link that may give one. Call it only after the link's
 * ownership check limited the request to the link's session.
 */
export function dispatchForLink<T>(
  tool: string,
  claims: Readonly<Record<string, string>> | undefined,
  owner: LinkOwnerFacts | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const verdict = tool === "permissions_respond" && claims !== undefined ? linkOwnerVerdict(claims, owner) : "no"
  if (verdict === "owner") return runAsLinkOwner(run)
  return verdict === "wrong_bot" ? runWithRefusalNote(WRONG_BOT, run) : run()
}
