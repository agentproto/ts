/**
 * `agentproto auth phone-connect allow|revoke|status`: the local administration of `accounts.phoneConnect`, the setting that says which Telegram
 * account may open the phone connection page. It is the only way to write the setting from a terminal (`config_set` and the agent tools refuse it).
 * It writes the local configuration file directly and prints ids and counts only, never a proof, a key or a secret. The daemon reads the setting
 * at every request, so a revoke acts on the next call of a page that is already open.
 */

import { parseArgs } from "node:util"

import { allowPhoneConnect, phoneConnectStatus, revokePhoneConnect, type PhoneConnectSetting } from "@agentproto/runtime"

export const PHONE_CONNECT_USAGE = `agentproto auth phone-connect — who may open the phone connection page

Usage:
  agentproto auth phone-connect allow  --telegram-id <digits> --bot-id <digits>
  agentproto auth phone-connect revoke (--telegram-id <digits> | --all)
  agentproto auth phone-connect status [--json]

  allow    lets the Telegram account of your private pairing, writing from that bot, open the page
           and start a first connection. The ids are digits: the account's, and the bot's (not its token).
  revoke   withdraws one account, or all of them. Acts at the next call of a page that is open.
  status   what is set now. Closed by default.

Only this command (and a host that is itself authorized) can write the setting: config_set and agent tools cannot.
`

function describe(s: PhoneConnectSetting): Record<string, unknown> {
  if (s.state === "on") return { state: "on", telegramIds: s.telegramIds, telegramBotIds: s.telegramBotIds }
  if (s.state === "invalid") return { state: "invalid", reason: s.reason }
  return { state: "off" }
}

export async function runAuthPhoneConnect(args: readonly string[]): Promise<number> {
  const [sub, ...rest] = args
  if (sub === undefined || sub === "--help" || sub === "-h") {
    process.stdout.write(PHONE_CONNECT_USAGE)
    return 0
  }
  if (sub !== "allow" && sub !== "revoke" && sub !== "status") {
    process.stderr.write(`agentproto auth phone-connect: unknown subcommand '${sub}'.\n\n${PHONE_CONNECT_USAGE}`)
    return 2
  }
  let values: { "telegram-id"?: string; "bot-id"?: string; all?: boolean; json?: boolean }
  try {
    values = parseArgs({
      args: [...rest],
      allowPositionals: false,
      options: { "telegram-id": { type: "string" }, "bot-id": { type: "string" }, all: { type: "boolean" }, json: { type: "boolean" } },
    }).values
  } catch (err) {
    process.stderr.write(`agentproto auth phone-connect ${sub}: ${(err as Error).message}\n`)
    return 2
  }
  const telegramId = values["telegram-id"]
  const botId = values["bot-id"]

  if (sub === "status") {
    const s = await phoneConnectStatus()
    if (values.json) process.stdout.write(`${JSON.stringify(describe(s))}\n`)
    else if (s.state === "on") process.stdout.write(`phone connection: on\n  accounts: ${s.telegramIds.join(", ")}\n  bots: ${s.telegramBotIds.join(", ")}\n`)
    else if (s.state === "invalid") process.stdout.write(`phone connection: closed (the setting is not valid: ${s.reason})\n`)
    else process.stdout.write("phone connection: off\n")
    return s.state === "invalid" ? 1 : 0
  }

  if (sub === "allow") {
    if (telegramId === undefined || botId === undefined || values.all) {
      process.stderr.write(`agentproto auth phone-connect allow: both --telegram-id and --bot-id are required.\n`)
      return 2
    }
    const out = await allowPhoneConnect({ telegramId, botId })
    if (!out.ok) {
      process.stderr.write(`agentproto auth phone-connect allow: ${out.reason}\n`)
      return 1
    }
    process.stdout.write(`phone connection: account ${telegramId} allowed from bot ${botId}\n`)
    return 0
  }

  if ((telegramId === undefined) === (values.all !== true)) {
    process.stderr.write("agentproto auth phone-connect revoke: give --telegram-id <digits> or --all (not both).\n")
    return 2
  }
  const out = await revokePhoneConnect(values.all ? { all: true } : { telegramId: telegramId as string })
  if (!out.ok) {
    process.stderr.write(`agentproto auth phone-connect revoke: ${out.reason}\n`)
    return 1
  }
  process.stdout.write(values.all ? "phone connection: all accounts withdrawn\n" : `phone connection: account ${telegramId} withdrawn\n`)
  return 0
}
