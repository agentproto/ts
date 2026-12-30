/**
 * Telegram bot credential store + MCP tools.
 *
 * Uses @agentproto/provider-kit's makeCredsStore so tokens live at
 * ~/.agentproto/telegram-bot-creds/<alias>.json with mode 0600. The value
 * is never echoed by any tool; status reads only report whether a token
 * exists and a one-way fingerprint/last4 identity.
 */

import { createHash, randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { makeCredsStore } from "@agentproto/provider-kit"
import { assertMayWriteBotToken } from "../operator-proof/owner-keys.js"
import { CONFIG_FILE_PATH } from "../config/config.js"
import { webhookRefusal } from "../operator-proof/telegram-entry.js"

export interface TelegramBotCreds {
  token: string
}

export interface TelegramBotCredsStore {
  read(alias: string): Promise<TelegramBotCreds | null>
  write(alias: string, creds: TelegramBotCreds): Promise<void>
  exists(alias: string): Promise<boolean>
}

export const TELEGRAM_BOT_CREDS_FAMILY = "telegram-bot"

/** Whether a bot credential file exists for `alias`, read without waiting (same location as the store). */
export function telegramBotCredsReadableSync(alias: string, home?: string): boolean {
  return existsSync(join(home ?? process.env["AGENTPROTO_HOME"] ?? join(homedir(), ".agentproto"), `${TELEGRAM_BOT_CREDS_FAMILY}-creds`, `${alias}.json`))
}

export function makeTelegramBotCredsStore(home?: string): TelegramBotCredsStore {
  const store = makeCredsStore<TelegramBotCreds>({
    family: TELEGRAM_BOT_CREDS_FAMILY,
    ...(home ? { home } : {}),
  })
  return {
    read: alias => store.read(alias),
    write: async (alias, creds) => {
      assertMayWriteBotToken(alias, home)
      await store.write(alias, creds)
    },
    exists: alias => store.exists(alias),
  }
}

function credentialIdentity(value: string): { fingerprint: string; last4?: string } {
  const hash = createHash("sha256").update(value, "utf8").digest("hex")
  const fingerprint = hash.slice(0, 16)
  const last4 = value.length >= 4 ? value.slice(-4) : undefined
  return { fingerprint, last4 }
}

export interface RegisterTelegramBotToolsOptions {
  telegramCreds: TelegramBotCredsStore
  /** Upper bound for the `getMe` call made by `telegram_bot_token_status` with `verify: true`. Default 10 000 ms. */
  verifyTimeoutMs?: number
}

export type TelegramTokenVerificationReason =
  | "token_rejected"
  | "telegram_error"
  | "timeout"
  | "network_error"
  | "telegram_token_not_configured"

export type TelegramTokenVerification =
  | { verified: true; bot: { id: number; username?: string; name?: string } }
  | { verified: false; reason: TelegramTokenVerificationReason; telegram_error?: string; http_status?: number }

/**
 * Ask Telegram who owns `token` (`getMe`). The request URL carries the token,
 * so nothing from a thrown error is ever copied into the result: a failure is
 * reduced to a fixed reason code.
 */
async function verifyTelegramToken(token: string, timeoutMs: number): Promise<TelegramTokenVerification> {
  let res: Response
  try {
    res = await fetch(`https://api.telegram.org/bot${token}/getMe`, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    const name = err instanceof Error ? err.name : ""
    return { verified: false, reason: name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error" }
  }
  type GetMeBody = {
    ok?: unknown
    description?: unknown
    result?: { id?: unknown; username?: unknown; first_name?: unknown }
  }
  let body: GetMeBody
  try {
    body = (await res.json()) as GetMeBody
  } catch (err) {
    // The timeout signal stays attached to the body stream: an abort while
    // reading is a timeout, any other unreadable body is a Telegram error.
    const name = err instanceof Error ? err.name : ""
    if (name === "TimeoutError" || name === "AbortError") return { verified: false, reason: "timeout" }
    body = {}
  }
  if (!res.ok || body.ok !== true || typeof body.result?.id !== "number") {
    const description = typeof body.description === "string" ? body.description.split(token).join("[redacted]") : undefined
    return {
      verified: false,
      reason: res.status === 401 ? "token_rejected" : "telegram_error",
      http_status: res.status,
      ...(description ? { telegram_error: description } : {}),
    }
  }
  const r = body.result
  return {
    verified: true,
    bot: {
      id: r.id as number,
      ...(typeof r.username === "string" ? { username: r.username } : {}),
      ...(typeof r.first_name === "string" ? { name: r.first_name } : {}),
    },
  }
}

export function registerTelegramBotTools(server: McpServer, opts: RegisterTelegramBotToolsOptions): void {
  const { telegramCreds } = opts
  const verifyTimeoutMs = opts.verifyTimeoutMs ?? 10_000

  server.tool(
    "telegram_bot_token_set",
    "Store or rotate a Telegram bot token. The token is written to a 0600 " +
      "file under ~/.agentproto/telegram-bot-creds/ and is never returned. " +
      "Use alias \"default\" for the primary bot, or a custom alias for " +
      "multiple bots.",
    {
      token: z
        .string()
        .min(1)
        .describe("The Telegram bot token from @BotFather. Stored, never echoed."),
      alias: z
        .string()
        .optional()
        .describe('Bot alias; default "default".'),
    },
    async ({ token, alias }) => {
      const botAlias = alias ?? "default"
      await telegramCreds.write(botAlias, { token })
      const identity = credentialIdentity(token)
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: true,
                alias: botAlias,
                fingerprint: identity.fingerprint,
                ...(identity.last4 ? { last4: identity.last4 } : {}),
              },
              null,
              2,
            ),
          },
        ],
      }
    },
  )

  server.tool(
    "telegram_bot_token_status",
    "Check whether a Telegram bot token is stored. Never returns the token; " +
      "only non-secret metadata (fingerprint, last4) so you can confirm which " +
      "secret is loaded. With verify: true it also asks Telegram (getMe) and " +
      "returns verified plus the bot's id, username and name, or the reason " +
      "for the refusal.",
    {
      alias: z
        .string()
        .optional()
        .describe('Bot alias; default "default".'),
      verify: z
        .boolean()
        .optional()
        .describe("Ask Telegram whether the stored token is accepted and which bot it belongs to. Default false."),
    },
    async ({ alias, verify }) => {
      const botAlias = alias ?? "default"
      const creds = await telegramCreds.read(botAlias)
      if (!creds || !creds.token) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                verify
                  ? { alias: botAlias, configured: false, verified: false, reason: "telegram_token_not_configured" }
                  : { alias: botAlias, configured: false },
              ),
            },
          ],
        }
      }
      const identity = credentialIdentity(creds.token)
      const verification = verify ? await verifyTelegramToken(creds.token, verifyTimeoutMs) : undefined
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                alias: botAlias,
                configured: true,
                fingerprint: identity.fingerprint,
                ...(identity.last4 ? { last4: identity.last4 } : {}),
                ...(verification ?? {}),
              },
              null,
              2,
            ),
          },
        ],
      }
    },
  )

  server.tool(
    "telegram_bot_set_webhook",
    "Call Telegram's setWebhook endpoint for a bot alias. Requires the token " +
      "to be configured with telegram_bot_token_set. Uses the configured " +
      "token; the secret_token is generated if omitted.",
    {
      alias: z
        .string()
        .optional()
        .describe('Bot alias; default "default".'),
      url: z
        .string()
        .url()
        .describe("Public HTTPS webhook URL (e.g. from cloudflared)."),
      secret_token: z
        .string()
        .min(1)
        .optional()
        .describe("Value for Telegram's secret_token webhook header. Generated if omitted."),
    },
    async ({ alias, url, secret_token }) => {
      const botAlias = alias ?? "default"
      const refused = webhookRefusal(botAlias, CONFIG_FILE_PATH())
      if (refused) return { content: [{ type: "text", text: refused }], isError: true }
      const creds = await telegramCreds.read(botAlias)
      if (!creds || !creds.token) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { ok: false, alias: botAlias, error: "telegram_token_not_configured" },
                null,
                2,
              ),
            },
          ],
          isError: true,
        }
      }

      const token = creds.token
      const generatedSecret = secret_token ?? randomBytes(32).toString("hex")
      const setUrl = `https://api.telegram.org/bot${token}/setWebhook`

      try {
        const res = await fetch(setUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url, secret_token: generatedSecret }),
        })
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>

        if (!res.ok || body.ok !== true) {
          const description = typeof body.description === "string" ? body.description : "unknown error"
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  { ok: false, alias: botAlias, telegram_error: description },
                  null,
                  2,
                ),
              },
            ],
            isError: true,
          }
        }

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: true,
                  alias: botAlias,
                  url,
                  secret_token: generatedSecret,
                },
                null,
                2,
              ),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: false,
                  alias: botAlias,
                  error: err instanceof Error ? err.message : String(err),
                },
                null,
                2,
              ),
            },
          ],
          isError: true,
        }
      }
    },
  )
}
