/**
 * `agentproto auth phone-connect allow|revoke|status`: the local administration of `accounts.phoneConnect`, the setting that says which Telegram
 * account may open the phone connection page. `config_set` refuses the key and no dedicated agent tool is wired to it; this command and an authorized host write it.
 * It writes the local configuration file directly and prints ids and counts only, never a proof, a key or a secret. The daemon reads the setting
 * at every request, so a revoke acts on the next call of a page that is already open.
 */

import { parseArgs } from "node:util"

import { allowPhoneConnect, createPhoneConnectAudit, fileAuditSink, phoneConnectAuditPath, phoneConnectStatus, revokePhoneConnect, type PhoneConnectSetting } from "@agentproto/runtime"

export const PHONE_CONNECT_USAGE = `agentproto auth phone-connect — who may open the phone connection page

Usage:
  agentproto auth phone-connect allow  --telegram-id <digits> --bot-id <digits>
  agentproto auth phone-connect revoke (--telegram-id <digits> | --all)
  agentproto auth phone-connect status [--json]

  allow    lets the Telegram account of your private pairing, writing from that bot, open the page
           and start a first connection. The ids are digits: the account's, and the bot's (not its token).
           It starts from empty lists when the access was closed, then prints what is allowed.
  revoke   withdraws one account, or all of them (the bots too when no account is left). Acts at the next call
           of a page that is open.
  status   what is set now. Closed by default.

The setting is read strictly: if config.json exists but cannot be read as a JSON object, allow and revoke refuse
and write nothing. Each change is read back, and recorded (time, action, account id) in the phone-connect audit log.
\`config_set\` and no dedicated agent tool write this setting; this command and an authorized host do.
`

function show(s: PhoneConnectSetting): string {
  if (s.state === "on") return `allowed Telegram account ids: ${s.telegramIds.join(", ")}; bot ids: ${s.telegramBotIds.join(", ")}`
  if (s.state === "invalid") return `closed (the setting is not valid: ${s.reason})`
  return "no account is allowed (closed)"
}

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
  const audit = createPhoneConnectAudit({ sink: fileAuditSink(phoneConnectAuditPath()) })
  const telegramId = values["telegram-id"]
  const botId = values["bot-id"]

  if (sub === "status") {
    const s = await phoneConnectStatus()
    if (values.json) process.stdout.write(`${JSON.stringify(describe(s))}\n`)
    else process.stdout.write(`phone connection: ${s.state === "on" ? "on" : s.state === "invalid" ? "invalid" : "off"}\n  ${show(s)}\n`)
    return s.state === "invalid" ? 1 : 0
  }

  if (sub === "allow") {
    if (telegramId === undefined || botId === undefined || values.all) {
      process.stderr.write(`agentproto auth phone-connect allow: both --telegram-id and --bot-id are required.\n`)
      return 2
    }
    const out = await allowPhoneConnect({ telegramId, botId }, { audit })
    if (!out.ok) {
      process.stderr.write(`agentproto auth phone-connect allow: ${out.reason}\n`)
      return 1
    }
    process.stdout.write(`phone connection: Telegram account id ${telegramId} is now allowed to open the page from bot id ${botId}\n  ${show(out.setting)}\n`)
    return 0
  }

  if ((telegramId === undefined) === (values.all !== true)) {
    process.stderr.write("agentproto auth phone-connect revoke: give --telegram-id <digits> or --all (not both).\n")
    return 2
  }
  const out = await revokePhoneConnect(values.all ? { all: true } : { telegramId: telegramId as string }, { audit })
  if (!out.ok) {
    process.stderr.write(`agentproto auth phone-connect revoke: ${out.reason}\n`)
    return 1
  }
  process.stdout.write(`${values.all ? "phone connection: all accounts withdrawn" : `phone connection: Telegram account id ${telegramId} withdrawn`}\n  ${show(out.setting)}\n`)
  return 0
}
