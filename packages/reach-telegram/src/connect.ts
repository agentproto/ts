/**
 * Telegram connection descriptor (`connect/v1`).
 *
 * Verification: `getMe` identifies the bot, then `getWebhookInfo` refuses an
 * active webhook (`webhook_active`) without touching it — `deleteWebhook` is
 * never called. Update intake uses `getUpdates` only: a fresh session reads
 * the current queue tail first, then long-polls from the next offset; a 409
 * stops the reader with `poll_conflict`. A test card carries inline buttons;
 * its callback data names a test id and an answer, and acknowledgement calls
 * `answerCallbackQuery`.
 *
 * The bot token goes only into the API path. No returned error, message or
 * result ever contains it or a URL.
 */

import {
  CONNECT_CONTRACT_VERSION,
  type ConnectBindingHooks,
  type ConnectDescriptor,
  type ConnectErrorCode,
  type ConnectEvent,
  type ConnectPollRequest,
  type ConnectPollResult,
  type ConnectTestAnswer,
  type ConnectTestCardHooks,
  type ConnectTestCardRequest,
  type ConnectTestCardResult,
  type ConnectUpdate,
  type ConnectVerifyResult,
} from "@agentproto/reach"

export const TELEGRAM_CONNECT_KIND = "telegram"

const TEST_CALLBACK_PREFIX = "reach:test:"
const TEST_CALLBACK_RE = /^reach:test:([0-9a-f]{6,64}):(confirm|dismiss)$/

export interface TelegramConnectDescriptorOptions {
  fetchImpl?: typeof fetch
  /** API root, injectable for tests. Default `https://api.telegram.org`. */
  apiBase?: string
  /** Extra time added to the caller's budget for one request; long polls get
   *  `timeoutMs + requestGraceMs`, other calls just this budget. */
  requestGraceMs?: number
}

type TelegramCallResult =
  | { ok: true; result: unknown }
  | { ok: false; error: ConnectErrorCode; retryable: boolean; aborted: boolean }

interface TelegramFailureBody {
  ok?: unknown
  error_code?: unknown
  description?: unknown
  result?: unknown
}

function mapFailure(status: number, body: TelegramFailureBody, method: string): TelegramCallResult {
  const errorCode = typeof body.error_code === "number" ? body.error_code : undefined
  const description = typeof body.description === "string" ? body.description.toLowerCase() : ""
  if (status === 409 && description.includes("webhook")) {
    return { ok: false, error: "webhook_active", retryable: false, aborted: false }
  }
  if (status === 409 || errorCode === 409 || description.includes("terminated by other getupdates")) {
    return { ok: false, error: "poll_conflict", retryable: false, aborted: false }
  }
  const sendMethod = method === "sendMessage" || method === "answerCallbackQuery"
  if (sendMethod && (status === 400 || status === 403 || errorCode === 400 || errorCode === 403)) {
    return { ok: false, error: "send_failed", retryable: false, aborted: false }
  }
  if (status === 401 || status === 403 || status === 404 || status === 400 || errorCode === 401 || errorCode === 403) {
    return { ok: false, error: "proof_refused", retryable: false, aborted: false }
  }
  return { ok: false, error: "network_error", retryable: true, aborted: false }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function chatTypeOf(raw: unknown): "private" | "group" | "other" {
  if (raw === "private") return "private"
  if (raw === "group" || raw === "supergroup") return "group"
  return "other"
}

function eventOfUpdate(raw: Record<string, unknown>): ConnectEvent {
  const message = raw.message
  if (isRecord(message)) {
    const chat = isRecord(message.chat) ? message.chat : undefined
    const from = isRecord(message.from) ? message.from : undefined
    const chatId = chat?.id
    const senderId = from?.id
    if ((typeof chatId === "number" || typeof chatId === "string") && (typeof senderId === "number" || typeof senderId === "string")) {
      const date = typeof message.date === "number" && Number.isFinite(message.date) ? message.date : undefined
      return {
        kind: "message",
        chatId: String(chatId),
        chatType: chatTypeOf(chat?.type),
        senderId: String(senderId),
        text: typeof message.text === "string" ? message.text : "",
        ...(date !== undefined ? { sentAt: new Date(date * 1000).toISOString() } : {}),
      }
    }
  }
  const callback = raw.callback_query
  if (isRecord(callback)) {
    const from = isRecord(callback.from) ? callback.from : undefined
    const message = isRecord(callback.message) ? callback.message : undefined
    const chat = message && isRecord(message.chat) ? message.chat : undefined
    const callbackId = callback.id
    const senderId = from?.id
    const chatId = chat?.id
    if (
      typeof callbackId === "string" &&
      typeof callback.data === "string" &&
      (typeof chatId === "number" || typeof chatId === "string") &&
      (typeof senderId === "number" || typeof senderId === "string") &&
      typeof message?.message_id === "number"
    ) {
      return {
        kind: "callback",
        callbackId,
        chatId: String(chatId),
        chatType: chatTypeOf(chat?.type),
        senderId: String(senderId),
        messageId: String(message.message_id),
        data: callback.data,
      }
    }
  }
  return { kind: "ignored" }
}

export function createTelegramConnectDescriptor(opts: TelegramConnectDescriptorOptions = {}): ConnectDescriptor {
  const doFetch = opts.fetchImpl ?? fetch
  const apiBase = (opts.apiBase ?? "https://api.telegram.org").replace(/\/+$/, "")
  const requestGraceMs = opts.requestGraceMs ?? 5000

  async function call(
    proof: string,
    method: string,
    body: Record<string, unknown> | undefined,
    signal?: AbortSignal,
    budgetMs: number = requestGraceMs,
  ): Promise<TelegramCallResult> {
    if (!proof) return { ok: false, error: "proof_refused", retryable: false, aborted: false }
    const timeout = AbortSignal.timeout(Math.max(1, budgetMs))
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    let res: Response
    try {
      res = await doFetch(`${apiBase}/bot${proof}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: combined,
      })
    } catch {
      return { ok: false, error: "network_error", retryable: true, aborted: signal?.aborted === true }
    }
    let json: TelegramFailureBody = {}
    try {
      json = (await res.json()) as TelegramFailureBody
    } catch {
      json = {}
    }
    if (!res.ok || json.ok !== true) return mapFailure(res.status, json, method)
    return { ok: true, result: json.result }
  }

  const binding: ConnectBindingHooks = {
    eligibleMessage(event) {
      return event.kind === "message" && event.chatType === "private"
    },
  }

  const testCard: ConnectTestCardHooks = {
    async send(request: ConnectTestCardRequest): Promise<ConnectTestCardResult> {
      const result = await call(
        request.proof,
        "sendMessage",
        {
          chat_id: request.chatId,
          text:
            "Reach test card\n\n" +
            "This card checks that the connected bot can send messages and receive a button press. " +
            "It has no authority over any real action.\n\n" +
            "Press a button to finish the test.",
          reply_markup: {
            inline_keyboard: [
              [
                { text: "Acknowledge", callback_data: `${TEST_CALLBACK_PREFIX}${request.testId}:confirm` },
                { text: "Dismiss", callback_data: `${TEST_CALLBACK_PREFIX}${request.testId}:dismiss` },
              ],
            ],
          },
        },
        request.signal,
      )
      if (!result.ok) {
        return { ok: false, error: result.error, ...(result.retryable ? { retryable: true } : {}) }
      }
      const messageId = isRecord(result.result) && typeof result.result.message_id === "number"
        ? String(result.result.message_id)
        : undefined
      if (messageId === undefined) return { ok: false, error: "send_failed" }
      return { ok: true, messageId }
    },
    parseCallback(data: string): ConnectTestAnswer | undefined {
      const m = TEST_CALLBACK_RE.exec(data)
      if (!m) return undefined
      return { testId: m[1] as string, answer: m[2] as string }
    },
    async acknowledge(request: { proof: string; callbackId: string; text: string; signal?: AbortSignal }): Promise<void> {
      await call(
        request.proof,
        "answerCallbackQuery",
        {
          callback_query_id: request.callbackId,
          text: request.text,
        },
        request.signal,
      )
    },
  }

  return {
    contract: CONNECT_CONTRACT_VERSION,
    kind: TELEGRAM_CONNECT_KIND,
    proofPrompt: "Telegram bot token from @BotFather",
    async verify(proof: string, ctx?: { signal?: AbortSignal }): Promise<ConnectVerifyResult> {
      if (!proof) return { ok: false, error: "proof_refused" }
      const me = await call(proof, "getMe", undefined, ctx?.signal)
      if (!me.ok) {
        return { ok: false, error: me.error, ...(me.retryable ? { retryable: true } : {}) }
      }
      const bot = isRecord(me.result) ? me.result : undefined
      if (!bot || typeof bot.id !== "number" || !Number.isSafeInteger(bot.id)) {
        return { ok: false, error: "proof_refused" }
      }
      const webhook = await call(proof, "getWebhookInfo", undefined, ctx?.signal)
      if (!webhook.ok) {
        return { ok: false, error: webhook.error, ...(webhook.retryable ? { retryable: true } : {}) }
      }
      if (isRecord(webhook.result) && typeof webhook.result.url === "string" && webhook.result.url !== "") {
        return { ok: false, error: "webhook_active" }
      }
      const identity = {
        botId: String(bot.id),
        ...(typeof bot.username === "string" ? { username: bot.username } : {}),
        ...(typeof bot.first_name === "string" ? { name: bot.first_name } : {}),
      }
      return { ok: true, identity }
    },
    binding,
    async poll(request: ConnectPollRequest): Promise<ConnectPollResult> {
      let boundary = request.cursor
      if (boundary === undefined) {
        // Start intake at a fresh queue boundary: read the current tail and
        // skip everything queued before this session.
        const tail = await call(
          request.proof,
          "getUpdates",
          { offset: -1, limit: 1, timeout: 0 },
          request.signal,
        )
        if (!tail.ok) {
          if (tail.aborted) return { ok: true, updates: [] }
          return { ok: false, error: tail.error, ...(tail.retryable ? { retryable: true } : {}) }
        }
        const list = Array.isArray(tail.result) ? tail.result : []
        const last = list.length > 0 && isRecord(list[list.length - 1]) ? list[list.length - 1] : undefined
        const lastId = typeof last?.update_id === "number" && Number.isSafeInteger(last.update_id)
          ? last.update_id
          : undefined
        if (lastId !== undefined) boundary = String(lastId + 1)
      }
      const timeoutSeconds = Math.max(0, Math.min(30, Math.floor(request.timeoutMs / 1000)))
      const body: Record<string, unknown> = {
        timeout: timeoutSeconds,
        allowed_updates: ["message", "callback_query"],
      }
      if (boundary !== undefined && /^-?\d+$/.test(boundary)) body.offset = Number(boundary)
      const response = await call(
        request.proof,
        "getUpdates",
        body,
        request.signal,
        request.timeoutMs + requestGraceMs,
      )
      if (!response.ok) {
        if (response.aborted && response.error === "network_error") return { ok: true, updates: [] }
        return { ok: false, error: response.error, ...(response.retryable ? { retryable: true } : {}) }
      }
      const rawUpdates = Array.isArray(response.result) ? response.result : []
      const updates: ConnectUpdate[] = []
      for (const raw of rawUpdates) {
        if (!isRecord(raw)) continue
        const updateId = raw.update_id
        if (typeof updateId !== "number" || !Number.isSafeInteger(updateId)) continue
        updates.push({
          updateId: String(updateId),
          nextCursor: String(updateId + 1),
          event: eventOfUpdate(raw),
        })
      }
      return {
        ok: true,
        updates,
        ...(request.cursor === undefined && boundary !== undefined ? { cursor: boundary } : {}),
      }
    },
    testCard,
  }
}
