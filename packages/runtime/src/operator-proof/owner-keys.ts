/**
 * The bot tokens the approval settings rely on.
 *
 * Once `approvals.humanTelegramIds` names an owner, the token stored under a
 * trusted alias (`approvals.permissionTelegramAlias`, default `default`, and
 * every `approvals.linkAnswerBots` entry) is what a Telegram identity is checked
 * against, so writing it takes the owner's proof. Any other alias, and every
 * alias while no owner is declared, is written as before.
 *
 * The settings themselves are `writable: false` in the config registry: no
 * daemon call changes them.
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { CONFIG_FILE_PATH } from "../config/save-config.js"
import { currentCallerProof } from "./context.js"

/** A bot alias is a file name: no separator, no leading dot. */
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/

/** The token of a trusted bot was stored without the operator's proof. */
export class OwnerProofRequiredError extends Error {
  constructor(readonly alias: string) {
    super(
      `the token of bot "${alias}" is used by the approval settings; storing it needs the operator proof. In a terminal on this machine: ` +
        `\`agentproto call telegram_bot_token_set --input @bot.json\`, bot.json holding {"alias": "${alias}", "token": "..."} (\`agentproto operator-credential status\` says whether this machine has the proof). Delete bot.json afterwards.`,
    )
    this.name = "OwnerProofRequiredError"
  }
}

type ApprovalSettings = {
  humanTelegramIds?: unknown
  permissionTelegramUserIds?: unknown
  permissionTelegramAlias?: unknown
  linkAnswerBots?: unknown
}

function approvalBotAliases(approvals: ApprovalSettings): string[] {
  const none = (list: unknown): boolean => list === undefined || (Array.isArray(list) && list.length === 0)
  if (none(approvals.humanTelegramIds) && none(approvals.permissionTelegramUserIds)) return []
  const trusted = [approvals.permissionTelegramAlias ?? "default", ...(Array.isArray(approvals.linkAnswerBots) ? approvals.linkAnswerBots : [])]
  return trusted.filter((alias): alias is string => typeof alias === "string").map(alias => alias.toLowerCase())
}

/** Missing, unreadable or invalid JSON is deferred by the migration. */
export function readApprovalBotAliases(config: string): string[] | undefined {
  try {
    const parsed = JSON.parse(readFileSync(config, "utf8")) as { approvals?: ApprovalSettings } | null
    return approvalBotAliases(parsed?.approvals ?? {})
  } catch {
    return undefined
  }
}

/** True when writing the token of `alias` takes the owner's proof. An unreadable config trusts every alias. */
export function isApprovalBot(alias: string, config: string): boolean {
  let approvals: ApprovalSettings
  try {
    approvals = (JSON.parse(readFileSync(config, "utf8")) as { approvals?: typeof approvals }).approvals ?? {}
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT"
  }
  return approvalBotAliases(approvals).includes(alias.toLowerCase())
}

export function assertBotAlias(alias: string): void {
  if (!ALIAS.test(alias)) throw new Error("invalid bot alias: use letters, digits, '.', '_' or '-', starting with a letter or a digit.")
}

/** Throws when the current call may not write the token of bot `alias`. `home`: the folder the store writes to, when not the daemon's own. */
export function assertMayWriteBotToken(alias: string, home?: string): void {
  assertBotAlias(alias)
  // The operator only: a paired device's proof does not say the owner is there, and a token outlives its pairing.
  if (currentCallerProof()?.kind === "operator" || !isApprovalBot(alias, home === undefined ? CONFIG_FILE_PATH() : join(home, "config.json"))) return
  throw new OwnerProofRequiredError(alias)
}
