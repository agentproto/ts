/**
 * May the holder of an app link session answer a permission request as the
 * owner? The one place that decides it, so an access registry can replace it.
 *
 * Yes only when the daemon verified the Telegram account itself and that
 * account is one of `approvals.humanTelegramIds`: through the owner's own
 * approval bot (`authBot`, stamped at the link exchange, since whoever mints a
 * link chooses the bot that verifies it), or through the owner opening
 * (`ownerKeyBound`). Which request may be answered is not decided here: the
 * link's ownership check limits it to the link's own session.
 */
import { runAsLinkOwner } from "../operator-proof/decision.js"

export interface LinkOwnerFacts {
  /** `approvals.humanTelegramIds`. */
  telegramIds: readonly string[]
  /** The alias of the bot that verifies a link answer (`approvals.permissionTelegramAlias`). */
  botAlias: string
}

export function linkOwnerMayAnswer(claims: Readonly<Record<string, string>>, owner: LinkOwnerFacts | undefined): boolean {
  const who = claims.telegramUserId
  if (owner === undefined || who === undefined || !owner.telegramIds.includes(who)) return false
  return claims.ownerKeyBound === "1" || claims.authBot === owner.botAlias
}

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
  const asOwner = tool === "permissions_respond" && claims !== undefined && linkOwnerMayAnswer(claims, owner)
  return asOwner ? runAsLinkOwner(run) : run()
}
