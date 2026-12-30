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

import { CONFIG_FILE_PATH } from "../config/config.js"
import { currentCallerProof } from "./context.js"

/** A bot alias is a file name: no separator, no leading dot. */
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/

/** True when writing the token of `alias` takes the owner's proof. An unreadable config trusts every alias. */
function isTrustedAlias(alias: string): boolean {
  let approvals: { humanTelegramIds?: unknown; permissionTelegramAlias?: unknown; linkAnswerBots?: unknown }
  try {
    approvals = (JSON.parse(readFileSync(CONFIG_FILE_PATH(), "utf8")) as { approvals?: typeof approvals }).approvals ?? {}
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT"
  }
  const owners = approvals.humanTelegramIds
  if (owners === undefined || (Array.isArray(owners) && owners.length === 0)) return false
  const trusted = [approvals.permissionTelegramAlias ?? "default", ...(Array.isArray(approvals.linkAnswerBots) ? approvals.linkAnswerBots : [])]
  // Compared without case: some file systems give "Default" and "default" the same file.
  return trusted.some(t => typeof t === "string" && t.toLowerCase() === alias.toLowerCase())
}

/** Throws when the current call may not write the token of bot `alias`. */
export function assertMayWriteBotToken(alias: string): void {
  if (!ALIAS.test(alias)) throw new Error("invalid bot alias: use letters, digits, '.', '_' or '-', starting with a letter or a digit.")
  const proof = currentCallerProof()?.kind
  if (proof === "operator" || proof === "paired" || !isTrustedAlias(alias)) return
  throw new Error(
    `the token of bot "${alias}" is used by the approval settings; storing it needs the operator proof (use the up-to-date agentproto CLI or MCP bridge; \`agentproto operator-credential status\`).`,
  )
}
