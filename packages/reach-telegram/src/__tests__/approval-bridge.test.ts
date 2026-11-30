/**
 * Telegram cards for the approvals engine: a pending approval that lists the
 * `telegram` channel becomes one message with Approve / Refuse buttons; a tap
 * from an allowed user in the configured chat decides it in-process; any other
 * tap is refused; a decision made elsewhere strips the buttons. The card is
 * Telegram HTML, announces every cut, and the files of `preview.attachments`
 * are uploaded as documents or photos.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { createSessionEventBus, type SessionEvent, type SessionEventBus } from "../../../runtime/src/session-event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../../../runtime/src/approvals/engine.js"
import { UI_CARD_CHANNEL } from "../../../runtime/src/approvals/registry.js"
import { createApprovalTelegramBridge } from "../approval-bridge.js"
import { htmlToPlain, splitCardMessages } from "../approval-card-text.js"

const CHAT = "4242"
const JEREMY = "1001"
const evidence = { ipAddress: "test", userAgent: "test" }

interface TgCall {
  method: string
  /** The JSON body, or for an upload the form fields (a file as `{ fileName, size }`). */
  body: Record<string, unknown>
}

/** `refuse` returns a Telegram error description for a call that must fail. */
function fakeTelegram(refuse?: (call: TgCall) => string | undefined): { fetchImpl: typeof fetch; calls: TgCall[] } {
  const calls: TgCall[] = []
  let nextMessageId = 700
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").pop()!
    let body: Record<string, unknown> = {}
    if (init?.body instanceof FormData) {
      for (const [key, value] of init.body.entries()) {
        body[key] = typeof value === "string" ? value : { fileName: value.name, size: value.size }
      }
    } else {
      body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    }
    const call = { method, body }
    calls.push(call)
    const refusal = refuse?.(call)
    if (refusal) {
      return new Response(JSON.stringify({ ok: false, description: refusal }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: nextMessageId++ } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch
  return { fetchImpl, calls }
}

const creds = { read: async () => ({ token: "TOKEN" }), write: async () => {}, exists: async () => true }

/** What the reader sees: the card's HTML with the tags parsed away. */
function plain(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
}

const CUT = /\[cut here: (\d+) more characters\. Full text on the approval page \("Voir"\)\.\]/

type Keyboard = Array<Array<{ text: string; callback_data?: string; url?: string }>>

function buttons(call: TgCall): Array<{ text: string; callback_data: string }> {
  return (call.body.reply_markup as { inline_keyboard: Keyboard }).inline_keyboard.flat() as Array<{
    text: string
    callback_data: string
  }>
}

function tap(data: string, opts: { userId?: string; chatId?: string } = {}) {
  return {
    update_id: 9,
    callback_query: {
      id: "cb-1",
      from: { id: Number(opts.userId ?? JEREMY) },
      message: { message_id: 700, chat: { id: Number(opts.chatId ?? CHAT) } },
      data,
    },
  }
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return
    await new Promise(r => setTimeout(r, 5))
  }
  throw new Error("condition never became true")
}

describe("createApprovalTelegramBridge", () => {
  let home: string
  let bus: SessionEventBus
  let events: SessionEvent[]
  let engine: ApprovalsEngine
  let tg: ReturnType<typeof fakeTelegram>

  const makeBridge = (over: Partial<Parameters<typeof createApprovalTelegramBridge>[0]> = {}) =>
    createApprovalTelegramBridge({
      events: bus,
      engine,
      telegramCreds: creds,
      alias: "default",
      chatId: CHAT,
      allowedUserIds: [JEREMY],
      fetchImpl: tg.fetchImpl,
      pageUrl: (id: string) => `https://example.org/approvals?approval=${id}`,
      ...over,
    })

  const request = (preview: unknown = { recipe: "linkedin", version: "1.0.1", tool: "linkedin_react", preview: "React to post 42" }) =>
    engine.request(
      {
        kind: "bureau.recipe-write",
        title: "linkedin · linkedin_react",
        preview,
        payload: { requestId: "req_1" },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      { sessionId: "sess_abc" },
    )

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "approval-tg-"))
    bus = createSessionEventBus()
    events = []
    bus.onAny(e => events.push(e))
    engine = createApprovalsEngine({ homeDir: home, sessionEvents: bus, channels: [UI_CARD_CHANNEL, "telegram"], ticketChannel: UI_CARD_CHANNEL })
    tg = fakeTelegram()
  })
  afterEach(() => {
    engine.dispose()
    rmSync(home, { recursive: true, force: true })
  })

  it("sends one message with Approve / Refuse buttons whose callback data is not the approval id", async () => {
    const bridge = makeBridge()
    bridge.start()
    const record = request()
    await until(() => tg.calls.length > 0)

    expect(tg.calls).toHaveLength(1)
    const send = tg.calls[0]!
    expect(send.method).toBe("sendMessage")
    expect(send.body.chat_id).toBe(CHAT)
    const text = String(send.body.text)
    expect(text).toContain("linkedin · linkedin_react")
    expect(text).toContain("React to post 42")
    expect(text).toContain("1.0.1")
    expect(text).toContain("sess_abc")
    expect(text).toContain("Expires:")
    const keys = buttons(send)
    expect(keys.map(b => b.text)).toEqual(["Approve", "Refuse"])
    for (const b of keys) {
      expect(b.callback_data).not.toContain(record.id)
      expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64)
    }
    bridge.stop()
  })

  it("uses the approval page alone when the preview asks for the webview form", async () => {
    const bridge = makeBridge({ announceOnRequested: false })
    bridge.start()
    const record = request({ summary: "Review the full dossier before deciding", presentation: "webview" })
    expect(await bridge.announce(record.id)).toEqual({ posted: true })
    const keys = buttons(tg.calls[0]!)
    expect(keys.map(b => b.text)).toEqual(["Voir"])
    expect(keys[0]).toMatchObject({ url: `https://example.org/approvals?approval=${record.id}` })
    // The page is the decision surface, through the same engine: the card
    // closes with the page's decision and the approval is decided once.
    const { ticket } = engine.mintCardTicket(record.id)
    await engine.decideByChannel(record.id, "approve", UI_CARD_CHANNEL, evidence, { ticket: ticket })
    expect(engine.get(record.id)!.status).toBe("approved")
    expect(engine.get(record.id)!.decision!.channel).toBe("ui_card")
    await until(() => tg.calls.some(c => c.method === "editMessageText"))
    const edit = tg.calls.find(c => c.method === "editMessageText")!
    expect(String(edit.body.text)).toContain("Approved via ui_card")
    expect((edit.body.reply_markup as { inline_keyboard: Keyboard }).inline_keyboard).toEqual([])
    bridge.stop()
  })

  it("uses the approval page alone for files the chat does not receive", async () => {
    const bridge = makeBridge({ announceOnRequested: false })
    const record = request({ summary: "Review this file", attachments: ["report.pdf"] })
    expect(await bridge.announce(record.id)).toEqual({ posted: true })
    expect(String(tg.calls[0]!.body.text)).toContain("Files: report.pdf (on the approval page)")
    const keys = buttons(tg.calls[0]!)
    expect(keys.map(b => b.text)).toEqual(["Voir"])
    expect(keys[0]).toMatchObject({ url: `https://example.org/approvals?approval=${record.id}` })
  })

  it("keeps Approve / Refuse and adds a Voir button on a truncated card", async () => {
    const bridge = makeBridge({ announceOnRequested: false })
    const record = request({ description: "long text ".repeat(600) })
    expect(await bridge.announce(record.id)).toEqual({ posted: true })
    expect(String(tg.calls[0]!.body.text)).toMatch(CUT)
    expect(buttons(tg.calls[0]!).map(b => b.text)).toEqual(["Approve", "Refuse", "Voir"])
    expect(buttons(tg.calls[0]!)[2]).toMatchObject({ url: `https://example.org/approvals?approval=${record.id}` })
  })

  it("with no approval page, sends the full text in successive messages and the last one decides natively", async () => {
    const bridge = makeBridge({ announceOnRequested: false, pageUrl: undefined })
    bridge.start()
    const record = request({ description: "long text ".repeat(600) })
    expect(await bridge.announce(record.id)).toEqual({ posted: true, fallback: "approval-page-unavailable" })
    const sends = tg.calls.filter(c => c.method === "sendMessage")
    expect(sends.length).toBeGreaterThan(1)
    // The whole request, nothing cut, nothing pointing at a page that does not exist.
    const joined = plain(sends.map(c => String(c.body.text)).join("\n"))
    expect(joined.split("long text").length - 1).toBe(600)
    expect(joined).not.toMatch(CUT)
    expect(joined).not.toContain("approval page")
    expect(joined).toContain("Session: sess_abc")
    expect(joined).toContain(`Expires: ${record.expiresAt}`)
    // The last message alone carries the decision: native buttons, no Voir ghost.
    const last = sends[sends.length - 1]!
    expect(buttons(last).map(b => b.text)).toEqual(["Approve", "Refuse"])
    for (const send of sends) {
      for (const row of (send.body.reply_markup as { inline_keyboard: Keyboard } | undefined)?.inline_keyboard ?? []) {
        for (const button of row) expect(button.url).toBeUndefined()
      }
    }
    // Same guarantees as any card: a tap from the allowed user decides through the engine.
    const data = buttons(last)[0]!.callback_data
    expect(data).not.toContain(record.id)
    expect(await bridge.handleUpdate(tap(data))).toEqual({ handled: true })
    expect(engine.get(record.id)!.status).toBe("approved")
    expect(engine.get(record.id)!.decision!.channel).toBe("telegram")
    bridge.stop()
  })

  it("falls back the same way for files the chat does not receive and for a webview presentation", async () => {
    const bridge = makeBridge({ announceOnRequested: false, pageUrl: undefined })
    bridge.start()
    const files = request({ summary: "Review this file", attachments: ["report.pdf"] })
    expect(await bridge.announce(files.id)).toEqual({ posted: true, fallback: "approval-page-unavailable" })
    let sends = tg.calls.filter(c => c.method === "sendMessage")
    expect(plain(String(sends.map(c => String(c.body.text)).join("\n")))).toContain("Files: report.pdf (not sent here)")
    expect(buttons(sends[sends.length - 1]!).map(b => b.text)).toEqual(["Approve", "Refuse"])

    tg.calls.length = 0
    const webview = request({ summary: "Dossier", presentation: "webview" })
    expect(await bridge.announce(webview.id)).toEqual({ posted: true, fallback: "approval-page-unavailable" })
    sends = tg.calls.filter(c => c.method === "sendMessage")
    expect(buttons(sends[sends.length - 1]!).map(b => b.text)).toEqual(["Approve", "Refuse"])
    for (const send of sends) {
      for (const row of (send.body.reply_markup as { inline_keyboard: Keyboard } | undefined)?.inline_keyboard ?? []) {
        for (const button of row) expect(button.url).toBeUndefined()
      }
    }
    for (const record of [files, webview]) {
      expect(engine.get(record.id)?.status).toBe("pending")
    }
    bridge.stop()
  })

  it("caps the fallback at eight messages and says on the decision card how much was left out", async () => {
    const bridge = makeBridge({ announceOnRequested: false, pageUrl: undefined })
    bridge.start()
    const record = request({ description: "y".repeat(40_000) })
    expect(await bridge.announce(record.id)).toEqual({ posted: true, fallback: "approval-page-unavailable" })
    const sends = tg.calls.filter(c => c.method === "sendMessage")
    expect(sends).toHaveLength(8)
    for (const send of sends) {
      expect(plain(String(send.body.text)).length).toBeLessThanOrEqual(4096)
    }
    const last = plain(String(sends[sends.length - 1]!.body.text))
    expect(last).toMatch(/\[\d+ more characters not shown: no approval page is configured \(approvals\.uiBaseUrl\)\.\]/)
    expect(last).not.toMatch(CUT)
    expect(last).toContain("Session: sess_abc")
    expect(last).toContain(`Expires: ${record.expiresAt}`)
    expect(buttons(sends[sends.length - 1]!).map(b => b.text)).toEqual(["Approve", "Refuse"])
    expect(engine.get(record.id)?.status).toBe("pending")
    bridge.stop()
  })

  it("warns about the missing approval page when it announces by itself, and still posts the fallback", async () => {
    const errors: unknown[] = []
    const bridge = makeBridge({ pageUrl: undefined, onError: err => errors.push(err) })
    bridge.start()
    request({ description: "long text ".repeat(600) })
    await until(() => tg.calls.some(c => c.method === "sendMessage"))
    await until(() => errors.length > 0)
    expect(String((errors[0] as Error).message)).toContain("approvals.uiBaseUrl")
    const sends = tg.calls.filter(c => c.method === "sendMessage")
    expect(buttons(sends[sends.length - 1]!).map(b => b.text)).toEqual(["Approve", "Refuse"])
    bridge.stop()
  })

  it("splits a fenced line of pure whitespace without hanging, and keeps every character", async () => {
    const pieces = splitCardMessages(`<pre>${" ".repeat(4000)}x</pre>`)
    expect(pieces.length).toBeGreaterThan(1)
    expect(htmlToPlain(pieces.join(""))).toContain("x")
    for (const piece of pieces) {
      expect((piece.match(/<pre>/g) ?? []).length).toBe((piece.match(/<\/pre>/g) ?? []).length)
    }
  })

  it("posts the fallback for a preview whose fenced block is one giant whitespace run", async () => {
    const bridge = makeBridge({ announceOnRequested: false, pageUrl: undefined })
    bridge.start()
    const record = request({
      summary: "Dossier",
      sections: [{ title: "blob", text: "```\n" + " ".repeat(4000) + "x\n```" }],
    })
    expect(await bridge.announce(record.id)).toEqual({ posted: true, fallback: "approval-page-unavailable" })
    const text = plain(tg.calls.filter(c => c.method === "sendMessage").map(c => String(c.body.text)).join("\n"))
    expect(text).toContain("x")
    expect(buttons(tg.calls[tg.calls.length - 1]!).map(b => b.text)).toEqual(["Approve", "Refuse"])
    bridge.stop()
  })

  it("still posts the decision card when one full-text message fails to send", async () => {
    let refused = false
    const flaky = fakeTelegram(call => {
      if (!refused && call.method === "sendMessage") {
        refused = true
        return "chat is unavailable"
      }
      return undefined
    })
    const errors: unknown[] = []
    const bridge = makeBridge({
      announceOnRequested: false,
      pageUrl: undefined,
      fetchImpl: flaky.fetchImpl,
      onError: err => errors.push(err),
    })
    bridge.start()
    const record = request({ description: "long text ".repeat(1200) })
    expect(await bridge.announce(record.id)).toEqual({ posted: true, fallback: "approval-page-unavailable" })
    const sends = flaky.calls.filter(c => c.method === "sendMessage")
    expect(sends.length).toBeGreaterThan(1)
    expect(buttons(sends[sends.length - 1]!).map(b => b.text)).toEqual(["Approve", "Refuse"])
    expect(errors).toHaveLength(1)
    expect(String((errors[0] as Error).message)).toContain("sendMessage")
    expect(engine.get(record.id)?.status).toBe("pending")
    bridge.stop()
  })

  it("decides through the telegram channel on a tap from the allowed user, then edits the message", async () => {
    const bridge = makeBridge()
    bridge.start()
    const record = request()
    await until(() => tg.calls.length > 0)
    const approve = buttons(tg.calls[0]!)[0]!

    const res = await bridge.handleUpdate(tap(approve.callback_data))
    expect(res).toEqual({ handled: true })

    const decided = engine.get(record.id)!
    expect(decided.status).toBe("approved")
    expect(decided.decision?.channel).toBe("telegram")
    expect(events).toContainEqual(expect.objectContaining({ type: "approval:decided", channel: "telegram" }))
    await until(() => tg.calls.some(c => c.method === "editMessageText"))
    const edit = tg.calls.find(c => c.method === "editMessageText")!
    expect(String(edit.body.text)).toContain("Approved via telegram")
    expect((edit.body.reply_markup as { inline_keyboard: Keyboard }).inline_keyboard).toEqual([])
    bridge.stop()
  })

  it("a cancelled request strips the buttons and says so", async () => {
    const bridge = makeBridge()
    bridge.start()
    const record = request()
    await until(() => tg.calls.length > 0)
    await engine.cancel(record.id, { sessionId: "sess_abc" }, { supersedeBy: "apr_next" })
    await until(() => tg.calls.some(c => c.method === "editMessageText"))
    const edit = tg.calls.find(c => c.method === "editMessageText")!
    expect(String(edit.body.text)).toContain("Cancelled")
    expect((edit.body.reply_markup as { inline_keyboard: Keyboard }).inline_keyboard).toEqual([])
    bridge.stop()
  })

  it("a plain cancel (no replacement named) reads neutrally", async () => {
    const bridge = makeBridge()
    bridge.start()
    const record = request()
    await until(() => tg.calls.length > 0)
    await engine.cancel(record.id, { sessionId: "sess_abc" })
    await until(() => tg.calls.some(c => c.method === "editMessageText"))
    const text = String(tg.calls.find(c => c.method === "editMessageText")!.body.text)
    expect(text).toContain("Cancelled: nothing was approved.")
    expect(text).not.toContain("replaced by")
    bridge.stop()
  })

  it("a Refuse tap denies the approval", async () => {
    const bridge = makeBridge()
    bridge.start()
    const record = request()
    await until(() => tg.calls.length > 0)
    await bridge.handleUpdate(tap(buttons(tg.calls[0]!)[1]!.callback_data))
    expect(engine.get(record.id)!.status).toBe("denied")
    bridge.stop()
  })

  it("refuses a tap from another user or another chat and leaves the approval pending", async () => {
    const bridge = makeBridge()
    bridge.start()
    const record = request()
    await until(() => tg.calls.length > 0)
    const data = buttons(tg.calls[0]!)[0]!.callback_data

    expect(await bridge.handleUpdate(tap(data, { userId: "9999" }))).toEqual({ handled: true })
    expect(await bridge.handleUpdate(tap(data, { chatId: "1" }))).toEqual({ handled: true })
    expect(engine.get(record.id)!.status).toBe("pending")
    expect(tg.calls.filter(c => c.method === "answerCallbackQuery")).toHaveLength(2)
    expect(tg.calls.some(c => c.method === "editMessageText")).toBe(false)

    // The real user can still decide afterwards.
    await bridge.handleUpdate(tap(data))
    expect(engine.get(record.id)!.status).toBe("approved")
    bridge.stop()
  })

  it("shows a 1500-character comment in full, within Telegram's 4096-character limit", async () => {
    const bridge = makeBridge()
    bridge.start()
    const comment = `${"Bonjour ".repeat(187)}Fin.`
    expect(comment.length).toBeGreaterThan(1500 - 10)
    request({ tool: "linkedin_react", comment })
    await until(() => tg.calls.length > 0)
    const text = String(tg.calls[0]!.body.text)
    expect(text).toContain(comment)
    expect(text).not.toContain("(truncated)")
    expect(text.length).toBeLessThanOrEqual(4096)
    bridge.stop()
  })

  it("truncates a 6000-character comment under 4096 characters and keeps Session and Expires", async () => {
    const bridge = makeBridge()
    bridge.start()
    const record = request({ tool: "linkedin_react", comment: "x".repeat(6000) })
    await until(() => tg.calls.length > 0)
    const text = plain(String(tg.calls[0]!.body.text))
    expect(text).not.toContain("(truncated)")
    expect(text).toMatch(CUT)
    expect(text.length).toBeLessThanOrEqual(4096)
    expect(text).toContain("Session: sess_abc")
    expect(text).toContain(`Expires: ${record.expiresAt}`)

    const { ticket } = engine.mintCardTicket(record.id)
    await engine.decideByChannel(record.id, "deny", UI_CARD_CHANNEL, evidence, { ticket: ticket })
    await until(() => tg.calls.some(c => c.method === "editMessageText"))
    const closed = plain(String(tg.calls.find(c => c.method === "editMessageText")!.body.text))
    expect(closed).toContain("Denied via ui_card")
    expect(closed.length).toBeLessThanOrEqual(4096)
    bridge.stop()
  })

  it("strips the buttons when another channel decides, and a later tap does nothing", async () => {
    const bridge = makeBridge()
    bridge.start()
    const record = request()
    await until(() => tg.calls.length > 0)
    const data = buttons(tg.calls[0]!)[0]!.callback_data

    const { ticket } = engine.mintCardTicket(record.id)
    await engine.decideByChannel(record.id, "deny", UI_CARD_CHANNEL, evidence, { ticket: ticket })
    await until(() => tg.calls.some(c => c.method === "editMessageText"))
    const edit = tg.calls.find(c => c.method === "editMessageText")!
    expect(String(edit.body.text)).toContain("Denied via ui_card")
    expect((edit.body.reply_markup as { inline_keyboard: Keyboard }).inline_keyboard).toEqual([])

    const before = tg.calls.length
    expect(await bridge.handleUpdate(tap(data))).toEqual({ handled: true })
    expect(engine.get(record.id)!.decision?.channel).toBe("ui_card")
    expect(engine.get(record.id)!.status).toBe("denied")
    expect(tg.calls.slice(before).map(c => c.method)).toEqual(["answerCallbackQuery"])
    bridge.stop()
  })

  it("sends nothing when the approval does not list the telegram channel", async () => {
    engine = createApprovalsEngine({ homeDir: home, sessionEvents: bus })
    const bridge = makeBridge({ engine })
    bridge.start()
    const record = request()
    expect(record.channels).not.toContain("telegram")
    await new Promise(r => setTimeout(r, 40))
    expect(tg.calls).toHaveLength(0)
    bridge.stop()
  })

  it("ignores updates that are not approval taps", async () => {
    const bridge = makeBridge()
    expect(await bridge.handleUpdate(tap("perm:abc:a"))).toEqual({ handled: false })
    expect(await bridge.handleUpdate({ message: { text: "hi" } })).toEqual({ handled: false })
  })

  describe("restart", () => {
    const cardFile = (id: string) => join(home, id, "adapter-state.json")
    const restart = () => {
      engine.dispose()
      bus = createSessionEventBus()
      events = []
      bus.onAny(e => events.push(e))
      engine = createApprovalsEngine({ homeDir: home, sessionEvents: bus, channels: [UI_CARD_CHANNEL, "telegram"], ticketChannel: UI_CARD_CHANNEL })
    }
    const edits = () => tg.calls.filter(c => c.method === "editMessageText")

    it("a tap on a card sent before the restart still decides through the telegram channel", async () => {
      const first = makeBridge()
      first.start()
      const record = request()
      await until(() => tg.calls.length > 0)
      const approve = buttons(tg.calls[0]!)[0]!
      first.stop()
      expect(existsSync(cardFile(record.id))).toBe(true)

      restart()
      const second = makeBridge()
      second.start()
      expect(await second.handleUpdate(tap(approve.callback_data))).toEqual({ handled: true })

      const decided = engine.get(record.id)!
      expect(decided.status).toBe("approved")
      expect(decided.decision?.channel).toBe("telegram")
      await until(() => edits().length === 1)
      expect(String(edits()[0]!.body.text)).toContain("Approved via telegram")
      expect(existsSync(cardFile(record.id))).toBe(false)
      second.stop()
    })

    it("keeps no bot token, chat id or user id in the card file", async () => {
      const bridge = makeBridge()
      bridge.start()
      const record = request()
      await until(() => tg.calls.length > 0)
      const raw = readFileSync(cardFile(record.id), "utf8")
      expect(raw).not.toContain("TOKEN")
      expect(raw).not.toContain(CHAT)
      expect(raw).not.toContain(JEREMY)
      expect(raw).not.toContain("chat_id")
      bridge.stop()
    })

    it("closes the message once at start when the approval was decided while the bridge was down", async () => {
      const first = makeBridge()
      first.start()
      const record = request()
      await until(() => tg.calls.length > 0)
      first.stop()

      restart()
      const { ticket } = engine.mintCardTicket(record.id)
      await engine.decideByChannel(record.id, "deny", UI_CARD_CHANNEL, evidence, { ticket: ticket })
      expect(edits()).toHaveLength(0)

      const second = makeBridge()
      second.start()
      await until(() => edits().length === 1)
      const edit = edits()[0]!
      expect(String(edit.body.text)).toContain("Denied via ui_card")
      expect((edit.body.reply_markup as { inline_keyboard: Keyboard }).inline_keyboard).toEqual([])
      await until(() => !existsSync(cardFile(record.id)))
      second.stop()

      // Another start finds no card left, so nothing is edited twice.
      const third = makeBridge()
      third.start()
      await new Promise(r => setTimeout(r, 40))
      expect(edits()).toHaveLength(1)
      third.stop()
    })

    it("removes the card file when another channel decides while the bridge runs", async () => {
      const bridge = makeBridge()
      bridge.start()
      const record = request()
      await until(() => tg.calls.length > 0)
      expect(existsSync(cardFile(record.id))).toBe(true)
      const { ticket } = engine.mintCardTicket(record.id)
      await engine.decideByChannel(record.id, "approve", UI_CARD_CHANNEL, evidence, { ticket: ticket })
      await until(() => !existsSync(cardFile(record.id)))
      bridge.stop()
    })
  })

  it("reports a failed sendMessage through onError", async () => {
    const errors: unknown[] = []
    const failing = (async () =>
      new Response(JSON.stringify({ ok: false, description: "chat not found" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch
    const bridge = makeBridge({ fetchImpl: failing, onError: err => errors.push(err) })
    bridge.start()
    request()
    await until(() => errors.length > 0)
    expect(String((errors[0] as Error).message)).toContain("sendMessage")
    expect(String((errors[0] as Error).message)).not.toContain("TOKEN")
    bridge.stop()
  })

  describe("card text", () => {
    const FOOTER_SESSION = "Session: sess_abc"

    async function cardFor(preview: unknown): Promise<string> {
      const bridge = makeBridge()
      bridge.start()
      request(preview)
      await until(() => tg.calls.length > 0)
      bridge.stop()
      return String(tg.calls[0]!.body.text)
    }

    it("renders a summary, sections and links as text, not as a JSON blob", async () => {
      const letter = `Dear team, ${"I would love to join. ".repeat(450)}`
      const html = await cardFor({
        summary: "Application to Acme for the staff engineer role",
        sections: [
          { title: "Cover letter", text: letter },
          { title: "What will be sent", text: "CV and cover letter to jobs@acme.test" },
        ],
        links: [{ label: "Offer", url: "https://acme.test/jobs/42" }],
      })
      const text = plain(html)
      expect(text).toContain("Application to Acme for the staff engineer role")
      expect(text).toContain("Cover letter\nDear team,")
      expect(text).toContain("What will be sent\nCV and cover letter to jobs@acme.test")
      expect(html).toContain('<a href="https://acme.test/jobs/42">Offer</a>')
      expect(text).toMatch(CUT)
      expect(text).not.toContain('{"title"')
      expect(text).not.toContain("sections:")
      expect(text.length).toBeLessThanOrEqual(3800)
      expect(text).toContain(FOOTER_SESSION)
      expect(text).toContain("Expires:")
      expect(text.startsWith("Approval needed: linkedin · linkedin_react\nKind: bureau.recipe-write\n\nApplication to Acme")).toBe(true)
    })

    it("never prints preview.presentation and renders sections written with a body", async () => {
      const html = await cardFor({
        summary: "Carte de test",
        presentation: "webview",
        sections: [{ title: "Test", body: "Message fictif pour verifier le rendu" }],
      })
      const text = plain(html)
      expect(text).not.toContain("presentation")
      expect(text).not.toContain("webview")
      expect(text).toContain("Test\nMessage fictif pour verifier le rendu")
    })

    it("the full-text fallback renders body sections and never the presentation", async () => {
      const { describeApprovalFull } = await import("../approval-card-text.js")
      const text = plain(
        describeApprovalFull({
          id: "apr_x", title: "t", kind: "k", channels: ["telegram"], status: "pending",
          preview: { summary: "S", presentation: "webview", sections: [{ title: "T", body: "B1", text: "ignored" }] },
        } as never),
      )
      expect(text).toContain("T\nB1")
      expect(text).not.toContain("ignored")
      expect(text).not.toContain("presentation")
    })

    it("does not let a long section push a short later one out of the card", async () => {
      const text = plain(
        await cardFor({
        sections: [
          { title: "First", text: "a".repeat(9000) },
          { title: "Second", text: "b".repeat(9000) },
          { title: "Third", text: "short third" },
        ],
        }),
      )
      expect(text).toContain("Third\nshort third")
      expect(text.match(/a+/g)!.some(run => run.length > 200)).toBe(true)
      expect(text.match(/b+/g)!.some(run => run.length > 200)).toBe(true)
      expect(text.length).toBeLessThanOrEqual(1800)
      expect(text).toContain(FOOTER_SESSION)
    })

    it("clips the summary to 600 characters and leaves a long extra string off", async () => {
      const text = plain(await cardFor({ summary: "s".repeat(1000), note: "n".repeat(1000) }))
      expect(text).toContain(`${"s".repeat(600)}\n[cut here: 400 more characters.`)
      expect(text).not.toContain("s".repeat(601))
      expect(text).not.toContain("note:")
      expect(text).toContain('+1 more details on the approval page ("Voir").')
    })

    it("only prints a link whose url is https", async () => {
      const text = await cardFor({
        summary: "links",
        links: [
          { label: "Script", url: "javascript:alert(1)" },
          { label: "Plain", url: "http://acme.test/x" },
          { label: "Not a url", url: "nope" },
          { label: "Safe", url: "https://acme.test/safe" },
        ],
      })
      expect(text).toContain('<a href="https://acme.test/safe">Safe</a>')
      expect(text).not.toContain("javascript:")
      expect(text).not.toContain("http://acme.test")
      expect(text).not.toContain("Not a url")
    })

    it("caps sections and links at 20 and skips entries that are not well formed", async () => {
      const sections = [
        ...Array.from({ length: 25 }, (_, i) => ({ title: `Sec${i}`, text: `text${i}` })),
      ]
      sections.splice(1, 0, { title: "NoText" } as never, { text: "NoTitle" } as never, "junk" as never)
      const links = Array.from({ length: 25 }, (_, i) => ({ label: `L${i}`, url: `https://acme.test/${i}` }))
      const html = await cardFor({ sections, links })
      const text = plain(html)
      expect(text).toContain("Sec4\ntext4")
      expect(text).not.toContain("Sec5")
      expect(text).not.toContain("NoText")
      expect(text).not.toContain("NoTitle")
      expect(text).not.toContain("junk")
      expect(html).toContain('<a href="https://acme.test/19">L19</a>')
      expect(text).not.toContain("L20")
      // What is left off the card is counted, not dropped.
      expect(text).toContain('20 more sections on the approval page ("Voir").')
      expect(text).toContain('5 more links on the approval page ("Voir").')
      expect(text.length).toBeLessThanOrEqual(1800)
      expect(text).toContain(FOOTER_SESSION)
    })

    it("keeps the footer when the links alone overflow the card", async () => {
      const links = Array.from({ length: 20 }, (_, i) => ({
        label: "x".repeat(120),
        url: `https://acme.test/${i}/${"p".repeat(2000)}`,
      }))
      const text = plain(await cardFor({ summary: "many links", links }))
      expect(text).toContain('20 more links on the approval page ("Voir").')
      expect(text.length).toBeLessThanOrEqual(3800)
      expect(text).toContain(FOOTER_SESSION)
      expect(text).toContain("Expires:")
    })

    it("does not repeat a long string value that is already inside the summary or a section", async () => {
      const text = plain(
        await cardFor({
          summary: "Write recipe linkedin v1.0.1",
          sections: [{ title: "What will change", text: "React to the LinkedIn post 42 of Acme" }],
          recipe: "linkedin",
          preview: "React to the LinkedIn post 42 of Acme",
          version: "1.0.1",
          tool: "linkedin_react",
        }),
      )
      expect(text.match(/React to the LinkedIn post 42 of Acme/g)).toHaveLength(1)
      expect(text).not.toContain("preview:")
      expect(text).toContain("recipe: linkedin")
      expect(text).toContain("version: 1.0.1")
      expect(text).toContain("tool: linkedin_react")
    })

    it("still renders a short value that happens to occur inside the summary", async () => {
      const text = plain(await cardFor({ summary: "Send 15 invoices and submit them", amount: "5", action: "submit" }))
      expect(text).toContain("amount: 5")
      expect(text).toContain("action: submit")
    })

    it("still dedupes a value of 20 characters or more contained in a section", async () => {
      const long = "Reply to the thread about the Q3 budget"
      const text = plain(
        await cardFor({
          sections: [{ title: "What will change", text: `${long} with the draft below` }],
          preview: long,
          tool: "mail_reply",
        }),
      )
      expect(text.match(new RegExp(long, "g"))).toHaveLength(1)
      expect(text).not.toContain("preview:")
      expect(text).toContain("tool: mail_reply")
    })

    it("renders a preview without the convention keys as one bold key per line", async () => {
      const html = await cardFor({
        recipe: "linkedin",
        version: "1.0.1",
        tool: "linkedin_react",
        preview: "React to post 42",
        counts: { likes: 3 },
        skipped: null,
      })
      const expires = engine.list({ status: "pending" })[0]!.expiresAt
      expect(html).toBe(
        [
          "<b>Approval needed: linkedin · linkedin_react</b>",
          "Kind: bureau.recipe-write",
          "<b>recipe</b>: linkedin",
          "<b>version</b>: 1.0.1",
          "<b>tool</b>: linkedin_react",
          "<b>preview</b>: React to post 42",
          '<b>counts</b>: {"likes":3}',
          "",
          FOOTER_SESSION,
          `Expires: ${expires}`,
        ].join("\n"),
      )
      expect(plain(html)).toBe(
        [
          "Approval needed: linkedin · linkedin_react",
          "Kind: bureau.recipe-write",
          "recipe: linkedin",
          "version: 1.0.1",
          "tool: linkedin_react",
          "preview: React to post 42",
          'counts: {"likes":3}',
          "",
          FOOTER_SESSION,
          `Expires: ${expires}`,
        ].join("\n"),
      )
    })

    it("treats a non-string summary as an ordinary key when no other convention key is present", async () => {
      const text = plain(await cardFor({ summary: { a: 1 }, tool: "t" }))
      expect(text).toContain('summary: {"a":1}')
    })
  })

  describe("readable card", () => {
    it("sends Telegram HTML: the approval's text is escaped and its Markdown is rendered, never shown raw", async () => {
      const bridge = makeBridge()
      bridge.start()
      request({
        summary: "Send <b>now</b> & wait",
        sections: [
          {
            title: "Cover <letter>",
            text: "# Letter\n\n**Merci** pour `cv.pdf`, voir [l'offre](https://acme.test/o?a=1&b=2)\n\n| Field | Value |\n|---|---|\n| Name | Jeremy |\n\n```\nraw <code>\n```",
          },
        ],
      })
      await until(() => tg.calls.length > 0)
      const send = tg.calls[0]!
      expect(send.body.parse_mode).toBe("HTML")
      const html = String(send.body.text)
      expect(html).toContain("Send &lt;b&gt;now&lt;/b&gt; &amp; wait")
      expect(html).toContain("<b>Cover &lt;letter&gt;</b>")
      expect(html).toContain("<b>Letter</b>")
      expect(html).toContain("<b>Merci</b> pour <code>cv.pdf</code>")
      expect(html).toContain('<a href="https://acme.test/o?a=1&amp;b=2">l\'offre</a>')
      expect(html).toContain("Field | Value\nName | Jeremy")
      expect(html).toContain("<pre>raw &lt;code&gt;</pre>")
      const text = plain(html)
      expect(text).not.toMatch(/(^|\n)#|\*\*|`|\|-/)
      bridge.stop()
    })

    it("never cuts silently: a cut says how much is left out and points at the approval page", async () => {
      const bridge = makeBridge()
      bridge.start()
      const letter = "Bonjour, je souhaite rejoindre votre equipe. ".repeat(250).trim()
      request({
        summary: "Submit the filled form: Backend Engineer at Acme Labs",
        sections: [
          { title: "Form fields", text: letter },
          { title: "What will be sent", text: "cv.pdf" },
        ],
      })
      await until(() => tg.calls.length > 0)
      const text = plain(String(tg.calls[0]!.body.text))
      expect(text).not.toContain("(truncated)")
      const kept = /Form fields\n([\s\S]*?)\n\[cut here: (\d+) more characters\. Full text on the approval page \("Voir"\)\.\]/.exec(text)
      expect(kept).not.toBeNull()
      // The card holds a prefix that ends on a word, and the count is exact.
      expect(letter.startsWith(kept![1]!)).toBe(true)
      expect(kept![1]!.length).toBeLessThanOrEqual(280)
      expect(letter[kept![1]!.length]).toBe(" ")
      expect(Number(kept![2])).toBe(letter.length - kept![1]!.length)
      expect(text).toContain("What will be sent\ncv.pdf")
      expect(text.length).toBeLessThanOrEqual(1800)
      bridge.stop()
    })

    it("closes an HTML card as HTML, and a plain card written before the HTML cards as plain text", async () => {
      const bridge = makeBridge()
      bridge.start()
      const record = request({ summary: "a < b" })
      await until(() => tg.calls.length > 0)
      await bridge.handleUpdate(tap(buttons(tg.calls[0]!)[0]!.callback_data))
      await until(() => tg.calls.some(c => c.method === "editMessageText"))
      const edit = tg.calls.find(c => c.method === "editMessageText")!
      expect(edit.body.parse_mode).toBe("HTML")
      expect(String(edit.body.text)).toContain("a &lt; b")
      expect(engine.get(record.id)!.status).toBe("approved")
      bridge.stop()

      // A card persisted by an older daemon: no parseMode, raw text.
      const old = request({ summary: "old" })
      const { ticket } = engine.mintCardTicket(old.id)
      await engine.decideByChannel(old.id, "deny", UI_CARD_CHANNEL, evidence, { ticket: ticket })
      engine.putAdapterState(old.id, "telegram", { token: "feedfeedfeed", messageId: 55, text: "a < b" })
      tg.calls.length = 0
      const second = makeBridge()
      second.start()
      await until(() => tg.calls.some(c => c.method === "editMessageText"))
      const oldEdit = tg.calls.find(c => c.method === "editMessageText")!
      expect(oldEdit.body.message_id).toBe(55)
      expect(oldEdit.body.parse_mode).toBeUndefined()
      expect(String(oldEdit.body.text)).toContain("a < b")
      second.stop()
    })

    it("falls back to plain text when Telegram refuses the HTML, instead of losing the card", async () => {
      const errors: unknown[] = []
      tg = fakeTelegram(call => (call.body.parse_mode === "HTML" ? "Bad Request: can't parse entities" : undefined))
      const bridge = makeBridge({ fetchImpl: tg.fetchImpl, onError: err => errors.push(err) })
      bridge.start()
      request({ summary: "a < b", sections: [{ title: "Note", text: "**bold**" }] })
      await until(() => tg.calls.length >= 2)
      const second = tg.calls[1]!
      expect(second.method).toBe("sendMessage")
      expect(second.body.parse_mode).toBeUndefined()
      expect(String(second.body.text)).toContain("a < b")
      expect(String(second.body.text)).toContain("Note\nbold")
      expect(buttons(second).map(b => b.text)).toEqual(["Approve", "Refuse"])
      expect(errors).toHaveLength(1)
      bridge.stop()
    })
  })

  describe("compact card", () => {
    async function cardFor(preview: unknown): Promise<string> {
      const bridge = makeBridge()
      bridge.start()
      request(preview)
      await until(() => tg.calls.length > 0)
      bridge.stop()
      return String(tg.calls[0]!.body.text)
    }

    it("keeps a card shaped like a CRM app decision under 1800 characters", async () => {
      const answers = `${"Answer line about the candidate and the role. ".repeat(60)}`.slice(0, 2400)
      const html = await cardFor({
        summary: "Decide: acme/backend, round 2",
        sections: [{ title: "answers.md", text: answers }],
        dossier: "acme/backend",
        action: "decide",
        round: 2,
        status: "open",
        decision: "go",
        comment: "c".repeat(300),
      })
      const text = plain(html)
      expect(text.length).toBeLessThanOrEqual(1800)
      expect(text).toMatch(CUT)
      expect(text).toContain("dossier: acme/backend · action: decide · round: 2 · status: open · decision: go")
      expect(text).not.toContain("ccccc")
      expect(text).toContain('+1 more details on the approval page ("Voir").')
    })

    it("keeps numbers and booleans even when long strings are left off", async () => {
      const text = plain(
        await cardFor({
          summary: "Pay the invoice",
          note: "n".repeat(100),
          amount: 5,
          urgent: true,
          other: "o".repeat(100),
        }),
      )
      expect(text).toContain("amount: 5")
      expect(text).toContain("urgent: true")
      expect(text).not.toContain("nnnnn")
      expect(text).toContain('+2 more details on the approval page ("Voir").')
    })

    it("shows 5 sections at most, each clipped to 280 characters", async () => {
      const text = plain(
        await cardFor({
          sections: Array.from({ length: 7 }, (_, i) => ({ title: `S${i}`, text: `${"w ".repeat(400)}` })),
        }),
      )
      expect(text).toContain("S4")
      expect(text).not.toContain("S5")
      expect(text).toContain('2 more sections on the approval page ("Voir").')
      expect(text.length).toBeLessThanOrEqual(1800)
    })

    it("renders a preview without convention keys exactly as before", async () => {
      const html = await cardFor({ recipe: "linkedin", tool: "react", body: "b".repeat(5000), n: 3 })
      expect(html.replace(/Expires: .*$/, "Expires: X")).toMatchInlineSnapshot(`
        "<b>Approval needed: linkedin · linkedin_react</b>
        Kind: bureau.recipe-write
        <b>recipe</b>: linkedin
        <b>tool</b>: react
        <b>body</b>: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb <i>[cut here: 2000 more characters. Full text on the approval page ("Voir").]</i>
        <b>n</b>: 3

        Session: sess_abc
        Expires: X"
      `)
    })
  })

  describe("attachments", () => {
    let data: string
    let dossier: string
    // A real 1x1 PNG header is not needed: an unreadable PNG is still a photo.
    const PNG = Buffer.from("not really a png")

    beforeEach(() => {
      data = mkdtempSync(join(tmpdir(), "approval-tg-data-"))
      dossier = join(data, "acme", "backend")
      mkdirSync(dossier, { recursive: true })
      writeFileSync(join(dossier, "cv.pdf"), "%PDF-1.4 cv")
      writeFileSync(join(dossier, "submit-page-filled.png"), PNG)
      writeFileSync(join(data, "secret.txt"), "outside the dossier")
    })
    afterEach(() => {
      rmSync(data, { recursive: true, force: true })
    })

    const uploads = () => tg.calls.filter(c => c.method === "sendDocument" || c.method === "sendPhoto")
    const card = () => tg.calls.find(c => c.method === "sendMessage")!
    const preview = (attachments: unknown) => ({
      summary: "Submit the filled form: Backend Engineer at Acme",
      dossier: "acme/backend",
      attachments,
    })

    it("uploads preview.attachments as a real document and a real photo, then sends the card that lists them", async () => {
      const bridge = makeBridge({ sendAttachments: true, attachmentDir: () => dossier })
      bridge.start()
      request(preview(["cv.pdf", "submit-page-filled.png"]))
      await until(() => tg.calls.some(c => c.method === "sendMessage"))

      expect(tg.calls.map(c => c.method)).toEqual(["sendDocument", "sendPhoto", "sendMessage"])
      const [doc, photo] = uploads()
      expect(doc!.body.chat_id).toBe(CHAT)
      expect(doc!.body.document).toEqual({ fileName: "cv.pdf", size: 11 })
      expect(String(doc!.body.caption)).toContain("cv.pdf")
      expect(photo!.body.photo).toEqual({ fileName: "submit-page-filled.png", size: PNG.length })

      const text = plain(String(card().body.text))
      expect(text).toContain("Attachments\ncv.pdf (11 B), sent above\nsubmit-page-filled.png (16 B), sent above")
      expect(text).not.toContain("attachments:")
      expect(buttons(card()).map(b => b.text)).toEqual(["Approve", "Refuse"])
      bridge.stop()
    })

    it("refuses a path that leaves the folder (.., absolute, outgoing symlink) and says so on the card", async () => {
      symlinkSync(join(data, "secret.txt"), join(dossier, "link-out.txt"))
      symlinkSync(join(dossier, "cv.pdf"), join(dossier, "link-in.pdf"))
      const bridge = makeBridge({ sendAttachments: true, attachmentDir: () => dossier })
      bridge.start()
      request(preview(["../../secret.txt", join(data, "secret.txt"), "link-out.txt", "sub/../../../secret.txt", "link-in.pdf"]))
      await until(() => tg.calls.some(c => c.method === "sendMessage"))

      // Only the symlink that stays inside the folder is uploaded.
      expect(uploads().map(c => (c.body.document as { fileName: string }).fileName)).toEqual(["cv.pdf"])
      const text = plain(String(card().body.text))
      const refused = "NOT attached, refused, the path leaves the approval folder"
      expect(text).toContain(`../../secret.txt: ${refused}`)
      expect(text).toContain(`${join(data, "secret.txt")}: ${refused}`)
      expect(text).toContain(`link-out.txt: ${refused}`)
      expect(text).toContain(`sub/../../../secret.txt: ${refused}`)
      expect(text).toContain("link-in.pdf (11 B), sent above")
      expect(JSON.stringify(tg.calls)).not.toContain("outside the dossier")
      bridge.stop()
    })

    it("reports a missing, empty or oversized file on the card instead of dropping it", async () => {
      writeFileSync(join(dossier, "empty.pdf"), "")
      writeFileSync(join(dossier, "huge.zip"), "")
      truncateSync(join(dossier, "huge.zip"), 51 * 1024 * 1024)
      mkdirSync(join(dossier, "folder"))
      const bridge = makeBridge({ sendAttachments: true, attachmentDir: () => dossier })
      bridge.start()
      request(preview(["missing.pdf", "huge.zip", "empty.pdf", "folder", "cv.pdf", 42]))
      await until(() => tg.calls.some(c => c.method === "sendMessage"))

      expect(uploads()).toHaveLength(1)
      const text = plain(String(card().body.text))
      expect(text).toContain("missing.pdf: NOT attached, file not found")
      expect(text).toContain("huge.zip: NOT attached, too large (51 MB, over the 50 MB attachment limit)")
      expect(text).toContain("empty.pdf: NOT attached, empty file")
      expect(text).toContain("folder: NOT attached, not a file")
      expect(text).toContain("cv.pdf (11 B), sent above")
      expect(text).toContain("(entry): NOT attached, not a file name")
      bridge.stop()
    })

    it("says so on the card when no folder is known or Telegram rejects the upload, and still sends the card", async () => {
      const noDir = makeBridge({ sendAttachments: true })
      noDir.start()
      request(preview(["cv.pdf"]))
      await until(() => tg.calls.some(c => c.method === "sendMessage"))
      expect(uploads()).toHaveLength(0)
      expect(plain(String(card().body.text))).toContain("cv.pdf: NOT attached, no folder is known for this approval")
      noDir.stop()

      const errors: unknown[] = []
      tg = fakeTelegram(call => (call.method === "sendDocument" ? "Bad Request: file must be non-empty" : undefined))
      const bridge = makeBridge({ sendAttachments: true, fetchImpl: tg.fetchImpl, attachmentDir: () => dossier, onError: e => errors.push(e) })
      bridge.start()
      request(preview(["cv.pdf", "submit-page-filled.png"]))
      await until(() => tg.calls.some(c => c.method === "sendMessage"))
      const text = plain(String(card().body.text))
      expect(text).toContain("cv.pdf: NOT attached, Telegram did not accept the file")
      expect(text).toContain("submit-page-filled.png (16 B), sent above")
      expect(errors).toHaveLength(1)
      bridge.stop()
    })

    it("sends an image Telegram refuses as a photo as a document instead", async () => {
      tg = fakeTelegram(call => (call.method === "sendPhoto" ? "Bad Request: PHOTO_INVALID_DIMENSIONS" : undefined))
      const bridge = makeBridge({ sendAttachments: true, fetchImpl: tg.fetchImpl, attachmentDir: () => dossier })
      bridge.start()
      request(preview(["submit-page-filled.png"]))
      await until(() => tg.calls.some(c => c.method === "sendMessage"))
      expect(tg.calls.map(c => c.method)).toEqual(["sendPhoto", "sendDocument", "sendMessage"])
      expect(plain(String(card().body.text))).toContain("submit-page-filled.png (16 B), sent above")
      bridge.stop()
    })

    it("leaves a card without file names in attachments unchanged: nothing is uploaded", async () => {
      const bridge = makeBridge({ sendAttachments: true, attachmentDir: () => dossier })
      bridge.start()
      request({ kind: "mail", subject: "Hello", attachments: [{ fileName: "cv.pdf", sizeBytes: 11 }] })
      await until(() => tg.calls.length > 0)
      expect(tg.calls.map(c => c.method)).toEqual(["sendMessage"])
      const text = plain(String(tg.calls[0]!.body.text))
      expect(text).toContain('attachments: [{"fileName":"cv.pdf","sizeBytes":11}]')
      expect(text).not.toContain("NOT attached")
      bridge.stop()
    })

    it("by default sends no file and the card has one Files line, never NOT attached", async () => {
      const bridge = makeBridge({ attachmentDir: () => dossier })
      bridge.start()
      request(preview(["cv.pdf", "submit-page-filled.png", "missing.pdf"]))
      await until(() => tg.calls.some(c => c.method === "sendMessage"))
      expect(tg.calls.map(c => c.method)).toEqual(["sendMessage"])
      const text = plain(String(card().body.text))
      expect(text).toContain("Files: cv.pdf, submit-page-filled.png, missing.pdf (on the approval page)")
      expect(text).not.toContain("NOT attached")
      expect(text).not.toContain("sent above")
      expect(text).not.toContain("attachments:")
      bridge.stop()
    })

    it("reads the CRM app shape ({ filename, mimeType }): a Files line, no upload by default", async () => {
      const bridge = makeBridge({ attachmentDir: () => dossier })
      bridge.start()
      request(
        preview([
          { filename: "cv.pdf", mimeType: "application/pdf" },
          { filename: "submit-page.png", mimeType: "image/png" },
        ]),
      )
      await until(() => tg.calls.some(c => c.method === "sendMessage"))
      expect(tg.calls.filter(c => c.method === "sendDocument")).toHaveLength(0)
      expect(tg.calls.map(c => c.method)).toEqual(["sendMessage"])
      expect(plain(String(card().body.text))).toContain("Files: cv.pdf, submit-page.png")
      bridge.stop()
    })

    it("drops { filename: '../x' } from the upload and leaves { mimeType } alone unclaimed", async () => {
      const bridge = makeBridge({ sendAttachments: true, attachmentDir: () => dossier })
      bridge.start()
      request(preview([{ filename: "../x" }, { mimeType: "a/b" }]))
      await until(() => tg.calls.some(c => c.method === "sendMessage"))
      expect(uploads()).toHaveLength(0)
      bridge.stop()
    })

    it("by default lists at most 10 names then counts the rest", async () => {
      const bridge = makeBridge({ attachmentDir: () => dossier })
      bridge.start()
      request(preview(Array.from({ length: 13 }, (_, i) => `f${i}.pdf`)))
      await until(() => tg.calls.some(c => c.method === "sendMessage"))
      const text = plain(String(card().body.text))
      expect(text).toContain("f9.pdf, +3 more (on the approval page)")
      expect(text).not.toContain("f10.pdf")
      bridge.stop()
    })
  })

  describe("tap identity and owner gate", () => {
    const OTHER = "2002"
    const setup = async (over: Partial<Parameters<typeof createApprovalTelegramBridge>[0]> = {}) => {
      const bridge = makeBridge({ allowedUserIds: [JEREMY, OTHER], ...over })
      bridge.start()
      const record = request()
      await until(() => tg.calls.length > 0)
      const [a, r] = buttons(tg.calls[0]!)
      return { bridge, record, a: a!.callback_data, r: r!.callback_data }
    }

    it("records the tapper's Telegram user id on the decision", async () => {
      const { bridge, record, a } = await setup()
      await bridge.handleUpdate(tap(a, { userId: OTHER }))
      const decided = engine.get(record.id)!
      expect(decided.status).toBe("approved")
      expect(decided.decision?.actorId).toBe(OTHER)
      bridge.stop()
    })

    it("refuses a tap from an allowed user who is not an owner, for Approve and Refuse", async () => {
      const { bridge, record, a, r } = await setup({ ownerUserIds: [JEREMY] })
      for (const data of [a, r]) {
        expect(await bridge.handleUpdate(tap(data, { userId: OTHER }))).toEqual({ handled: true })
      }
      expect(engine.get(record.id)!.status).toBe("pending")
      const answers = tg.calls.filter(c => c.method === "answerCallbackQuery")
      expect(answers).toHaveLength(2)
      for (const c of answers) expect(c.body.text).toBe("Not authorised.")
      expect(tg.calls.some(c => c.method === "editMessageText")).toBe(false)
      bridge.stop()
    })

    it("decides and records the id when the tapper is in both lists", async () => {
      const { bridge, record, r } = await setup({ ownerUserIds: [JEREMY] })
      await bridge.handleUpdate(tap(r, { userId: JEREMY }))
      const decided = engine.get(record.id)!
      expect(decided.status).toBe("denied")
      expect(decided.decision?.actorId).toBe(JEREMY)
      bridge.stop()
    })

    it.each([[undefined], [[]]])("an absent or empty owner list changes nothing (%j)", async owners => {
      const { bridge, record, a } = await setup({ ownerUserIds: owners as readonly string[] | undefined })
      await bridge.handleUpdate(tap(a, { userId: OTHER }))
      expect(engine.get(record.id)!.status).toBe("approved")
      bridge.stop()
    })

  })

  it("with no reach config (default options) announces by itself and writes no reach.json", async () => {
    const bridge = makeBridge()
    bridge.start()
    const record = request()
    await until(() => tg.calls.length > 0)
    expect(tg.calls.map(c => c.method)).toEqual(["sendMessage"])
    expect(existsSync(join(home, record.id, "reach.json"))).toBe(false)
    expect(record).not.toHaveProperty("reach")
    bridge.stop()
  })

  describe("announceOnRequested: false (the REACH router decides)", () => {
    it("posts nothing on approval:requested, and announce() posts exactly once", async () => {
      const bridge = makeBridge({ announceOnRequested: false })
      bridge.start()
      const record = request()
      await new Promise(r => setTimeout(r, 20))
      expect(tg.calls).toHaveLength(0)

      expect(await bridge.announce(record.id)).toEqual({ posted: true })
      expect(tg.calls.map(c => c.method)).toEqual(["sendMessage"])
      expect(await bridge.announce(record.id)).toEqual({ posted: false, reason: "already-posted" })
      expect(tg.calls).toHaveLength(1)
      bridge.stop()
    })

    it("says why it posted nothing: unknown, no telegram channel, not pending", async () => {
      const bridge = makeBridge({ announceOnRequested: false })
      bridge.start()
      expect(await bridge.announce("apr_ghost")).toEqual({ posted: false, reason: "not-found" })
      const noTelegram = engine.request(
        { kind: "send", title: "Send", preview: {}, payload: { x: 1 }, channels: ["ui_card"] },
        { operator: true },
      )
      expect(await bridge.announce(noTelegram.id)).toEqual({ posted: false, reason: "channel-not-listed" })
      const decided = request()
      await engine.decideByChannel(decided.id, "deny", "telegram", evidence)
      expect(await bridge.announce(decided.id)).toEqual({ posted: false, reason: "not-pending" })
      expect(tg.calls).toHaveLength(0)
      bridge.stop()
    })

    it("still closes its card when the approval is decided elsewhere", async () => {
      const bridge = makeBridge({ announceOnRequested: false })
      bridge.start()
      const record = request()
      await bridge.announce(record.id)
      await engine.decideByChannel(record.id, "approve", "telegram", evidence)
      await until(() => tg.calls.some(c => c.method === "editMessageText"))
      const edit = tg.calls.find(c => c.method === "editMessageText")!
      expect(String(edit.body.text)).toContain("Approved via telegram.")
      bridge.stop()
    })

    it("still restores a card at start, and announce() then counts it as already posted", async () => {
      const first = makeBridge()
      first.start()
      const record = request()
      await until(() => tg.calls.length > 0)
      first.stop()

      const second = makeBridge({ announceOnRequested: false })
      second.start()
      await new Promise(r => setTimeout(r, 20))
      expect(await second.announce(record.id)).toEqual({ posted: false, reason: "already-posted" })
      expect(tg.calls.filter(c => c.method === "sendMessage")).toHaveLength(1)
      second.stop()
    })
  })

  it("requires at least one allowed user id", () => {
    expect(() => makeBridge({ allowedUserIds: [] })).toThrow(/allowedUserIds/)
  })

  describe("legacy card file", () => {
    // The single-adapter file a daemon wrote before adapter state became
    // generic: `<id>/telegram-card.json`, flat (the approval id inside).
    // It must still be read, so a card sent before an upgrade still decides.
    const legacyCardFile = (id: string) => join(home, id, "telegram-card.json")
    const seedLegacy = (record: { id: string }, over: Record<string, unknown> = {}) => {
      mkdirSync(join(home, record.id), { recursive: true })
      writeFileSync(
        legacyCardFile(record.id),
        JSON.stringify({ token: "legacy01", approvalId: record.id, messageId: 61, text: "Legacy card.", ...over }),
      )
    }

    it("the engine still reads it, through the generic adapter state", () => {
      const record = request()
      seedLegacy(record)
      expect(engine.getAdapterState(record.id, "telegram")).toMatchObject({ token: "legacy01", messageId: 61 })
      expect(engine.listAdapterStates("telegram").map(e => e.approvalId)).toContain(record.id)
    })

    it("a tap on a card persisted by an older daemon still decides through the telegram channel", async () => {
      const record = request()
      seedLegacy(record)
      const bridge = makeBridge()
      bridge.start()
      // Restoring a still-pending legacy card tracks it silently: no message
      // is sent, only the tap answers.
      expect(await bridge.handleUpdate(tap(`apr:legacy01:a`))).toEqual({ handled: true })
      const decided = engine.get(record.id)!
      expect(decided.status).toBe("approved")
      expect(decided.decision?.channel).toBe("telegram")
      // Closing the card removes the legacy file too.
      await until(() => !existsSync(legacyCardFile(record.id)))
      expect(existsSync(join(home, record.id, "adapter-state.json"))).toBe(false)
      bridge.stop()
    })

    it("a decided approval's legacy card is closed once at start and its file removed", async () => {
      const record = request()
      const { ticket } = engine.mintCardTicket(record.id)
      await engine.decideByChannel(record.id, "deny", UI_CARD_CHANNEL, evidence, { ticket: ticket })
      seedLegacy(record)
      const bridge = makeBridge()
      bridge.start()
      await until(() => tg.calls.some(c => c.method === "editMessageText"))
      const edit = tg.calls.find(c => c.method === "editMessageText")!
      expect(edit.body.message_id).toBe(61)
      expect(String(edit.body.text)).toContain("Denied via ui_card")
      await until(() => !existsSync(legacyCardFile(record.id)))
      bridge.stop()
    })
  })
})
