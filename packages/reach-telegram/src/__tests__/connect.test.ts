import { describe, expect, it } from "vitest"
import { createTelegramConnectDescriptor } from "../connect.js"

interface Call {
  method: string
  body: Record<string, unknown> | undefined
  url: string
}

function fakeTelegram(responses: Record<string, (call: Call) => { status?: number; json: unknown }>) {
  const calls: Call[] = []
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const raw = String(url)
    const method = raw.slice(raw.lastIndexOf("/") + 1)
    const body = init?.body !== undefined ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    const call: Call = { method, body, url: raw }
    calls.push(call)
    const responder = responses[method]
    if (!responder) throw new Error(`unexpected telegram call ${method}`)
    const answer = responder(call)
    return new Response(JSON.stringify(answer.json), { status: answer.status ?? 200 })
  }) as typeof fetch
  return { fetchImpl, calls }
}

const TOKEN = "123456:TEST_SECRET_TOKEN"

describe("telegram connect descriptor", () => {
  it("verifies getMe and refuses an active webhook without deleting it", async () => {
    const { fetchImpl, calls } = fakeTelegram({
      getMe: () => ({ json: { ok: true, result: { id: 42, username: "my_bot", first_name: "My Bot" } } }),
      getWebhookInfo: () => ({ json: { ok: true, result: { url: "https://hooks.example/bot" } } }),
    })
    const descriptor = createTelegramConnectDescriptor({ fetchImpl })
    const result = await descriptor.verify(TOKEN)
    expect(result).toEqual({ ok: false, error: "webhook_active" })
    expect(calls.map(c => c.method)).toEqual(["getMe", "getWebhookInfo"])
    expect(calls.some(c => /deleteWebhook|setWebhook/i.test(c.method))).toBe(false)
  })

  it("returns the verified identity when no webhook is active and refuses a rejected token", async () => {
    const ok = fakeTelegram({
      getMe: () => ({ json: { ok: true, result: { id: 42, username: "my_bot", first_name: "My Bot" } } }),
      getWebhookInfo: () => ({ json: { ok: true, result: { url: "" } } }),
    })
    const descriptor = createTelegramConnectDescriptor({ fetchImpl: ok.fetchImpl })
    expect(await descriptor.verify(TOKEN)).toEqual({
      ok: true,
      identity: { botId: "42", username: "my_bot", name: "My Bot" },
    })

    const refused = fakeTelegram({
      getMe: () => ({ status: 401, json: { ok: false, error_code: 401, description: "Unauthorized" } }),
    })
    const refusedDescriptor = createTelegramConnectDescriptor({ fetchImpl: refused.fetchImpl })
    expect(await refusedDescriptor.verify(TOKEN)).toEqual({ ok: false, error: "proof_refused" })
  })

  it("starts at a fresh queue boundary, normalizes updates and advances nextCursor", async () => {
    const { fetchImpl, calls } = fakeTelegram({
      getUpdates: call => {
        if (call.body?.offset === -1) {
          return { json: { ok: true, result: [{ update_id: 10 }] } }
        }
        return {
          json: {
            ok: true,
            result: [
              {
                update_id: 11,
                message: {
                  message_id: 1,
                  date: 1_700_000_000,
                  chat: { id: 777, type: "private" },
                  from: { id: 777 },
                  text: "123456",
                },
              },
              {
                update_id: 12,
                callback_query: {
                  id: "cb1",
                  from: { id: 777 },
                  message: { message_id: 5, chat: { id: 777, type: "private" } },
                  data: "reach:test:abcdef:confirm",
                },
              },
              { update_id: 13 },
            ],
          },
        }
      },
    })
    const descriptor = createTelegramConnectDescriptor({ fetchImpl })
    const result = await descriptor.poll({ proof: TOKEN, timeoutMs: 100, cursor: undefined })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.cursor).toBe("11")
    expect(result.updates).toEqual([
      {
        updateId: "11",
        nextCursor: "12",
        event: {
          kind: "message",
          chatId: "777",
          chatType: "private",
          senderId: "777",
          text: "123456",
          sentAt: new Date(1_700_000_000 * 1000).toISOString(),
        },
      },
      {
        updateId: "12",
        nextCursor: "13",
        event: {
          kind: "callback",
          callbackId: "cb1",
          chatId: "777",
          chatType: "private",
          senderId: "777",
          messageId: "5",
          data: "reach:test:abcdef:confirm",
        },
      },
      { updateId: "13", nextCursor: "14", event: { kind: "ignored" } },
    ])
    expect(calls).toHaveLength(2)
    expect(calls[1]?.body?.offset).toBe(11)
    expect(calls[0]?.url).toContain(TOKEN) // fake URL only; nothing returns it
  })

  it("keeps the long poll open for timeoutMs plus the grace, not just the grace", async () => {
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 60)
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer)
            reject(new DOMException("Aborted", "AbortError"))
          },
          { once: true },
        )
      })
      return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 })
    }) as typeof fetch
    const descriptor = createTelegramConnectDescriptor({ fetchImpl, requestGraceMs: 20 })
    expect(await descriptor.poll({ proof: TOKEN, timeoutMs: 100, cursor: "7" })).toEqual({
      ok: true,
      updates: [],
    })
  })

  it("maps a refused send to send_failed while a refused credential stays proof_refused", async () => {
    const { fetchImpl } = fakeTelegram({
      sendMessage: () => ({ status: 400, json: { ok: false, error_code: 400, description: "Bad Request: chat not found" } }),
      getMe: () => ({ status: 400, json: { ok: false, error_code: 400, description: "Bad Request: invalid token" } }),
    })
    const descriptor = createTelegramConnectDescriptor({ fetchImpl })
    expect(await descriptor.testCard.send({ proof: TOKEN, chatId: "777", testId: "abcdef" })).toEqual({
      ok: false,
      error: "send_failed",
    })
    expect(await descriptor.verify(TOKEN)).toEqual({ ok: false, error: "proof_refused" })
  })

  it("resumes from the saved cursor and stops on polling conflict", async () => {
    const resumed = fakeTelegram({
      getUpdates: () => ({ json: { ok: true, result: [] } }),
    })
    const descriptor = createTelegramConnectDescriptor({ fetchImpl: resumed.fetchImpl })
    const result = await descriptor.poll({ proof: TOKEN, timeoutMs: 100, cursor: "20" })
    expect(result).toEqual({ ok: true, updates: [] })
    expect(resumed.calls).toHaveLength(1)
    expect(resumed.calls[0]?.body?.offset).toBe(20)

    const conflict = fakeTelegram({
      getUpdates: () => ({
        status: 409,
        json: { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" },
      }),
    })
    const conflictDescriptor = createTelegramConnectDescriptor({ fetchImpl: conflict.fetchImpl })
    expect(await conflictDescriptor.poll({ proof: TOKEN, timeoutMs: 100, cursor: "20" })).toEqual({
      ok: false,
      error: "poll_conflict",
    })
  })

  it("sends the test card, parses only its own callbacks and acknowledges them", async () => {
    const { fetchImpl, calls } = fakeTelegram({
      sendMessage: () => ({ json: { ok: true, result: { message_id: 99 } } }),
      answerCallbackQuery: () => ({ json: { ok: true, result: true } }),
    })
    const descriptor = createTelegramConnectDescriptor({ fetchImpl })
    const sent = await descriptor.testCard.send({ proof: TOKEN, chatId: "777", testId: "abcdef" })
    expect(sent).toEqual({ ok: true, messageId: "99" })
    const markup = calls[0]?.body?.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }
    const data = markup.inline_keyboard[0]?.map(button => button.callback_data) ?? []
    expect(data).toEqual(["reach:test:abcdef:confirm", "reach:test:abcdef:dismiss"])

    expect(descriptor.testCard.parseCallback("reach:test:abcdef:confirm")).toEqual({
      testId: "abcdef",
      answer: "confirm",
    })
    expect(descriptor.testCard.parseCallback("reach:test:abcdef:dismiss")).toEqual({
      testId: "abcdef",
      answer: "dismiss",
    })
    expect(descriptor.testCard.parseCallback("apr:abcdef:a")).toBeUndefined()
    expect(descriptor.testCard.parseCallback("reach:test:foreign:confirm")).toBeUndefined()

    await descriptor.testCard.acknowledge({ proof: TOKEN, callbackId: "cb1", text: "Expired." })
    expect(calls[1]?.method).toBe("answerCallbackQuery")
    expect(calls[1]?.body).toEqual({ callback_query_id: "cb1", text: "Expired." })
  })

  it("requires the card message id on send and on callback events", async () => {
    const missingId = fakeTelegram({
      sendMessage: () => ({ json: { ok: true, result: {} } }),
    })
    expect(
      await createTelegramConnectDescriptor({ fetchImpl: missingId.fetchImpl }).testCard.send({
        proof: TOKEN,
        chatId: "777",
        testId: "abcdef",
      }),
    ).toEqual({ ok: false, error: "send_failed" })

    const noMessageId = fakeTelegram({
      getUpdates: () => ({
        json: {
          ok: true,
          result: [
            {
              update_id: 1,
              callback_query: {
                id: "cb1",
                from: { id: 777 },
                message: { chat: { id: 777, type: "private" } },
                data: "reach:test:abcdef:confirm",
              },
            },
          ],
        },
      }),
    })
    const descriptor = createTelegramConnectDescriptor({ fetchImpl: noMessageId.fetchImpl })
    const result = await descriptor.poll({ proof: TOKEN, timeoutMs: 100, cursor: "1" })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.updates[0]?.event).toEqual({ kind: "ignored" })
  })
})
