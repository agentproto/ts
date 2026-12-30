/**
 * The inbound entry and the webhook of a bot that answers approvals.
 *
 * The approval bridge takes a button press from a `telegram` entry of the
 * approval bot, signed with the entry's secret. So creating or changing such an
 * entry, or pointing that bot's webhook somewhere, takes the owner's proof (the
 * operator or a paired device), and the bridge only reads an entry marked as
 * set with it or carried over during the one-time upgrade.
 */

import { currentCallerProof } from "./context.js"
import { assertBotAlias, isApprovalBot } from "./owner-keys.js"

export interface EntryDefinition {
  provider: string
  alias: string
  source?: string
  secret?: string
  insecure?: boolean
  mode?: string
  enabled?: boolean
}

export const hasOwnerEntryProof = (): boolean => {
  const kind = currentCallerProof()?.kind
  return kind === "operator" || kind === "paired"
}

export const isApprovalEntry = (e: EntryDefinition | undefined, config: string): boolean =>
  e?.provider === "telegram" && typeof e.alias === "string" && isApprovalBot(e.alias, config)

export const entryDefinitionChanged = (prev: EntryDefinition, next: EntryDefinition): boolean =>
  prev.provider !== next.provider ||
  prev.alias !== next.alias ||
  prev.source !== next.source ||
  prev.secret !== next.secret ||
  !!prev.insecure !== !!next.insecure ||
  prev.mode !== (next.mode ?? "route-or-spawn") ||
  prev.enabled !== (next.enabled ?? true)

/** How to set an entry the approval bridge reads. */
export const HOW_TO_SET_ENTRY =
  "In a terminal on the machine that runs the daemon: `agentproto approvals secure-webhook` takes over an existing entry; " +
  "a new one is created with `agentproto call inbound_endpoint_create --input @entry.json`."

/** Judge one write of an entry: throws when it needs the owner's proof, else says whether the result is marked. */
export function judgeEntryWrite(prev: (EntryDefinition & { ownerProof?: boolean }) | undefined, next: EntryDefinition, config: string): boolean {
  const owner = hasOwnerEntryProof()
  const changed = prev === undefined || entryDefinitionChanged(prev, next)
  if (!owner && changed && (isApprovalEntry(next, config) || isApprovalEntry(prev, config))) {
    throw new Error(`the Telegram entry of a bot that answers approvals takes the owner's proof to create or change. ${HOW_TO_SET_ENTRY}`)
  }
  if (!owner) return !changed && prev?.ownerProof === true
  const fresh = prev === undefined || prev.ownerProof === true || prev.secret !== next.secret
  if (!fresh && isApprovalEntry(next, config)) {
    throw new Error(`this entry was set without the owner's proof: give it a new secret. ${HOW_TO_SET_ENTRY}`)
  }
  return fresh
}

/** Deleting an entry of an approval bot takes the same proof: without it the owner's buttons stop working. */
export function judgeEntryRemoval(prev: EntryDefinition | undefined, config: string): void {
  if (!hasOwnerEntryProof() && isApprovalEntry(prev, config)) {
    throw new Error(`the Telegram entry of a bot that answers approvals takes the owner's proof to delete. ${HOW_TO_SET_ENTRY}`)
  }
}

/** Why this call may not point the webhook of bot `alias`, or undefined. */
export function webhookRefusal(alias: string, config: string): string | undefined {
  assertBotAlias(alias)
  if (hasOwnerEntryProof() || !isApprovalBot(alias, config)) return undefined
  return (
    `bot "${alias}" answers approvals: pointing its webhook takes the owner's proof. In a terminal on the machine that runs the daemon: ` +
    `\`agentproto call telegram_bot_set_webhook --input @hook.json\`, hook.json holding {"alias": "${alias}", "url": "...", "secret_token": "..."}.`
  )
}
