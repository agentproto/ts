/**
 * Telegram cards for a re-presented approval: the "later" and "drop it"
 * buttons carry the wait's id and reach the host's judge; a reminder replaces
 * the live card (buttons stripped, "replaced" appended) and posts a new one
 * with the reminder text; a tap on a replaced card is still the same answer to
 * the same approval, or a clean refusal once it is decided.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createApprovalTelegramBridge, type ApprovalTelegramBridge } from "@agentproto/reach-telegram"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL } from "../approvals/registry.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"

const CHAT = "4242"
const OWNER = "1001"
const creds = { read: async () => ({ token: "TOKEN" }), write: async () => {}, exists: async () => true }

interface TgCall {
  method: string
  body: Record<string, unknown>
}

function fakeTelegram() {
  const calls: TgCall[] = []
  let nextMessageId = 700
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: String(url).split("/").pop()!, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> })
    return new Response(JSON.stringify({ ok: true, result: { message_id: nextMessageId++ } }), { status: 200 })
  }) as typeof fetch
  return { fetchImpl, calls }
}

type Keyboard = Array<Array<{ text: string; callback_data?: string }>>
const keys = (call: TgCall) => (call.body.reply_markup as { inline_keyboard: Keyboard }).inline_keyboard.flat()
const tap = (data: string, opts: string | { userId?: string; messageId?: number } = OWNER) => {
  const o = typeof opts === "string" ? { userId: opts } : opts
  return {
    update_id: 1,
    callback_query: { id: "cb", from: { id: Number(o.userId ?? OWNER) }, message: { message_id: o.messageId ?? 700, chat: { id: Number(CHAT) } }, data },
  }
}

describe("a reminder card", () => {
  let home: string
  let bus: SessionEventBus
  let engine: ApprovalsEngine
  let tg: ReturnType<typeof fakeTelegram>
  let bridge: ApprovalTelegramBridge
  let answers: Array<{ waitId: string; optionId: string; fromId: string }>

  const request = () =>
    engine.request({ kind: "send", title: "Send the invoice", preview: { summary: "Invoice 42" }, payload: { n: 1 } }, { sessionId: "sess_1" })

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tg-represent-"))
    bus = createSessionEventBus()
    engine = createApprovalsEngine({ homeDir: home, sessionEvents: bus, channels: [UI_CARD_CHANNEL, "telegram"], ticketChannel: UI_CARD_CHANNEL })
    tg = fakeTelegram()
    answers = []
    bridge = createApprovalTelegramBridge({
      events: bus,
      engine,
      telegramCreds: creds,
      alias: "default",
      chatId: CHAT,
      allowedUserIds: [OWNER],
      fetchImpl: tg.fetchImpl,
      announceOnRequested: false,
      waitActions: {
        optionsFor: () => ({
          waitId: "fu_0123456789abcdef0123",
          options: [
            { id: "snooze:tomorrow", label: "Later: tomorrow" },
            { id: "snooze:3d", label: "Later: in 3 days" },
            { id: "drop", label: "Drop it" },
          ],
        }),
        answer: async (waitId, optionId, fromId) => {
          answers.push({ waitId, optionId, fromId })
          return { ok: true, message: "Reminder set." }
        },
      },
    })
    bridge.start()
  })
  afterEach(() => {
    bridge.stop()
    engine.dispose()
    rmSync(home, { recursive: true, force: true })
  })

  it("carries the wait's id on the later / drop buttons, within Telegram's limit, after Approve / Refuse", async () => {
    const apr = request()
    await bridge.announce(apr.id)
    const buttons = keys(tg.calls[0]!)
    expect(buttons.map(b => b.text)).toEqual(["Approve", "Refuse", "Later: tomorrow", "Later: in 3 days", "Drop it"])
    // Each deferral sits on its own row, so three of them never share the button width.
    const rows = (tg.calls[0]!.body.reply_markup as { inline_keyboard: unknown[][] }).inline_keyboard
    expect(rows.map(row => row.length)).toEqual([2, 1, 1, 1])
    const waitButtons = buttons.slice(2)
    for (const b of waitButtons) {
      expect(b.callback_data).toContain("fu_0123456789abcdef0123")
      expect(Buffer.byteLength(b.callback_data!)).toBeLessThanOrEqual(64)
    }
    expect(buttons[0]!.callback_data).not.toContain(apr.id)
  })

  it("a tap on later / drop from the owner reaches the host's judge; anyone else is refused", async () => {
    const apr = request()
    await bridge.announce(apr.id)
    const later = keys(tg.calls[0]!)[2]!.callback_data!
    expect(await bridge.handleUpdate(tap(later))).toEqual({ handled: true })
    expect(answers).toEqual([{ waitId: "fu_0123456789abcdef0123", optionId: "snooze:tomorrow", fromId: OWNER }])
    expect(tg.calls.at(-1)).toMatchObject({ method: "answerCallbackQuery", body: { text: "Reminder set." } })

    await bridge.handleUpdate(tap(later, "9999"))
    expect(answers).toHaveLength(1)
    expect(tg.calls.at(-1)!.body.text).toBe("You can't answer this request here.")

    await bridge.handleUpdate(tap("wt:fu_x:evil"))
    expect(answers).toHaveLength(1)
    // Nothing decided the approval.
    expect(engine.get(apr.id)?.status).toBe("pending")
  })

  it("a reminder replaces the live card: old buttons stripped, new card with the reminder and a higher ordinal", async () => {
    const apr = request()
    await bridge.announce(apr.id)
    expect(await bridge.announce(apr.id)).toEqual({ posted: false, reason: "already-posted" })
    expect(await bridge.announce(apr.id, { ordinal: 1 })).toEqual({ posted: false, reason: "already-posted" })

    await bridge.supersede(apr.id)
    const edit = tg.calls.find(c => c.method === "editMessageText")!
    expect(String(edit.body.text)).toContain("Replaced by a newer reminder.")
    expect((edit.body.reply_markup as { inline_keyboard: Keyboard }).inline_keyboard).toEqual([])

    expect(await bridge.announce(apr.id, { ordinal: 2, preface: "Reminder 1. Asked 1 day ago and still unanswered." })).toEqual({ posted: true })
    const sends = tg.calls.filter(c => c.method === "sendMessage")
    expect(sends).toHaveLength(2)
    expect(String(sends[1]!.body.text)).toContain("Reminder 1. Asked 1 day ago and still unanswered.")
    expect(String(sends[1]!.body.text)).toContain("Invoice 42")
    expect(String(sends[1]!.body.text)).not.toEqual(String(sends[0]!.body.text))
    // The same ordinal again is the same presentation.
    expect(await bridge.announce(apr.id, { ordinal: 2 })).toEqual({ posted: false, reason: "already-posted" })
  })

  it("announcing a higher ordinal replaces the live card even when nobody retired it first", async () => {
    const apr = request()
    await bridge.announce(apr.id)
    await bridge.announce(apr.id, { ordinal: 2, preface: "again" })
    expect(tg.calls.filter(c => c.method === "editMessageText")).toHaveLength(1)
    expect(tg.calls.filter(c => c.method === "sendMessage")).toHaveLength(2)
  })

  it("a tap on a replaced card cannot decide the approval; the current card does", async () => {
    const apr = request()
    await bridge.announce(apr.id)
    const oldApprove = keys(tg.calls[0]!)[0]!.callback_data!
    const oldRefuse = keys(tg.calls[0]!)[1]!.callback_data!
    await bridge.supersede(apr.id)
    await bridge.announce(apr.id, { ordinal: 2, preface: "again" })

    // Replaced card callbacks leave the request intact.
    expect(await bridge.handleUpdate(tap(oldApprove, { messageId: 700 + tg.calls.indexOf(tg.calls.filter(c => c.method === "sendMessage")[0]!) }))).toEqual({ handled: true })
    expect(engine.get(apr.id)?.status).toBe("pending")
    expect(tg.calls.at(-1)).toMatchObject({ method: "answerCallbackQuery", body: { text: "This request is no longer available on this message." } })

    await bridge.handleUpdate(tap(oldRefuse, { messageId: 700 + tg.calls.indexOf(tg.calls.filter(c => c.method === "sendMessage")[0]!) }))
    expect(engine.get(apr.id)?.status).toBe("pending")

    // The current card is the only one that can decide.
    const current = tg.calls.filter(c => c.method === "sendMessage").at(-1)!
    const currentApprove = keys(current)[0]!.callback_data!
    expect(await bridge.handleUpdate(tap(currentApprove, { messageId: 700 + tg.calls.indexOf(current) }))).toEqual({ handled: true })
    expect(engine.get(apr.id)?.status).toBe("approved")
  })

  it("shortens a long deferral label with a visible ellipsis so Telegram never cuts it", async () => {
    bridge.stop()
    const long = createApprovalTelegramBridge({
      events: bus,
      engine,
      telegramCreds: creds,
      alias: "default",
      chatId: CHAT,
      allowedUserIds: [OWNER],
      fetchImpl: tg.fetchImpl,
      announceOnRequested: false,
      waitActions: {
        optionsFor: () => ({
          waitId: "fu_0123456789abcdef0123",
          options: [{ id: "snooze:later", label: "Later: in three whole days and a bit more" }],
        }),
        answer: async () => ({ ok: true }),
      },
    })
    long.start()
    await long.announce(request().id)
    const buttons = keys(tg.calls[0]!)
    expect(buttons[2]!.text).toBe("Later: in three whole days…")
    expect(buttons[2]!.text.length).toBeLessThanOrEqual(28)
    long.stop()
  })

  it("without the host's wait actions the card is unchanged", async () => {
    bridge.stop()
    const plain = createApprovalTelegramBridge({
      events: bus,
      engine,
      telegramCreds: creds,
      alias: "default",
      chatId: CHAT,
      allowedUserIds: [OWNER],
      fetchImpl: tg.fetchImpl,
      announceOnRequested: false,
    })
    const apr = request()
    await plain.announce(apr.id)
    expect(keys(tg.calls.at(-1)!).map(b => b.text)).toEqual(["Approve", "Refuse"])
    expect(await plain.handleUpdate(tap("wt:fu_0123456789abcdef0123:drop"))).toEqual({ handled: true })
    plain.stop()
  })
})
