/**
 * Telegram bridge for the pending-permissions inbox: each parked permission on
 * a configured tool (default `send_message`) becomes a Telegram message with
 * tap buttons; a tap routes `allow_once` / `reject_once` back to the pending
 * permission. Everything outside the configured tools, chat and users is
 * ignored, and an unconfigured bridge does not exist.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { parkHeld } from "./helpers/held-permission.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import { createPermissionTelegramBridge } from "@agentproto/reach-telegram"

const CHAT = "4242"
const JEREMY = "1001"

interface TgCall {
  method: string
  body: Record<string, unknown>
}

function fakeTelegram(): { fetchImpl: typeof fetch; calls: TgCall[] } {
  const calls: TgCall[] = []
  let nextMessageId = 500
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").pop()!
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    calls.push({ method, body })
    return new Response(JSON.stringify({ ok: true, result: { message_id: nextMessageId++ } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch
  return { fetchImpl, calls }
}

const creds = { read: async () => ({ token: "TOKEN" }), write: async () => {}, exists: async () => true }

function tap(data: string, opts: { userId?: string; chatId?: string; messageId?: number } = {}) {
  return {
    update_id: 9,
    callback_query: {
      id: "cb-1",
      from: { id: Number(opts.userId ?? JEREMY) },
      message: { message_id: opts.messageId ?? 500, chat: { id: Number(opts.chatId ?? CHAT) } },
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

describe("createPermissionTelegramBridge", () => {
  let tmp: string
  let bus: SessionEventBus
  let registry: SessionsRegistry
  let tg: ReturnType<typeof fakeTelegram>

  const makeBridge = (over: Partial<Parameters<typeof createPermissionTelegramBridge>[0]> = {}) =>
    createPermissionTelegramBridge({
      events: bus,
      registry,
      telegramCreds: creds,
      alias: "default",
      chatId: CHAT,
      allowedUserIds: [JEREMY],
      fetchImpl: tg.fetchImpl,
      ...over,
    })

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "perm-tg-"))
    bus = createSessionEventBus()
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
    tg = fakeTelegram()
  })
  afterEach(() => {
    registry.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  it("sends a plain-text message with Allow/Reject buttons for a parked send_message", async () => {
    const bridge = makeBridge()
    bridge.start()
    void parkHeld(registry, { cwd: tmp,
      toolName: "send_message",
      text: 'Allow "send_message" on agentpush?',
      rawInput: { alias: "agentpush", toolName: "send_message", args: { to: "marie", text: "Bonjour Marie" } },
    })
    await until(() => tg.calls.length > 0)

    const send = tg.calls[0]!
    expect(send.method).toBe("sendMessage")
    expect(send.body.chat_id).toBe(CHAT)
    expect(send.body.parse_mode).toBeUndefined()
    expect(String(send.body.text)).toContain("send_message")
    expect(String(send.body.text)).toContain("Bonjour Marie")
    const keyboard = (send.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> })
      .inline_keyboard.flat()
    expect(keyboard).toHaveLength(2)
    for (const b of keyboard) expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64)
    bridge.stop()
  })

  it("shows a 1500-character message in full, within Telegram's 4096-character limit", async () => {
    const bridge = makeBridge()
    bridge.start()
    const text = `${"Bonjour ".repeat(187)}Fin.`
    void parkHeld(registry, { cwd: tmp,
      toolName: "send_message",
      text: "?",
      rawInput: { alias: "agentpush", toolName: "send_message", args: { to: "marie", text } },
    })
    await until(() => tg.calls.length > 0)
    const sent = String(tg.calls[0]!.body.text)
    expect(sent).toContain(text)
    expect(sent).not.toContain("(truncated)")
    expect(sent.length).toBeLessThanOrEqual(4096)
    bridge.stop()
  })

  it("truncates a 6000-character message under 4096 characters, closing line included", async () => {
    const bridge = makeBridge()
    bridge.start()
    const outcome = (await parkHeld(registry, { cwd: tmp,
      toolName: "send_message",
      text: "?",
      rawInput: { alias: "agentpush", toolName: "send_message", args: { to: "marie", text: "x".repeat(6000) } },
    })).outcome
    await until(() => tg.calls.length > 0)
    const sent = String(tg.calls[0]!.body.text)
    expect(sent).toContain("(truncated)")
    expect(sent.length).toBeLessThanOrEqual(4096)
    expect(sent).toContain("Session:")

    const allow = (tg.calls[0]!.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
      .inline_keyboard.flat()[0]!
    await bridge.handleUpdate(tap(allow.callback_data))
    await outcome
    const edit = tg.calls.find(c => c.method === "editMessageText")!
    expect(String(edit.body.text).length).toBeLessThanOrEqual(4096)
    bridge.stop()
  })

  it("does not message for tools outside the configured list", async () => {
    const bridge = makeBridge()
    bridge.start()
    void parkHeld(registry, { cwd: tmp, toolName: "upload_media", text: "?" })
    await new Promise(r => setTimeout(r, 40))
    expect(tg.calls).toHaveLength(0)
    bridge.stop()
  })

  it("routes an Allow tap from the allowed user to approve, then closes the buttons", async () => {
    const bridge = makeBridge()
    bridge.start()
    const outcome = (await parkHeld(registry, { cwd: tmp, toolName: "send_message", text: "?" })).outcome
    await until(() => tg.calls.length > 0)
    const allow = (tg.calls[0]!.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> })
      .inline_keyboard.flat()[0]!

    const res = await bridge.handleUpdate(tap(allow.callback_data))
    expect(res).toEqual({ handled: true })
    await expect(outcome).resolves.toMatchObject({ decision: "approve", optionId: "allow_once" })
    expect(tg.calls.map(c => c.method)).toContain("answerCallbackQuery")
    const edit = tg.calls.find(c => c.method === "editMessageText")
    expect(edit?.body.message_id).toBe(500)
    expect(edit?.body.reply_markup).toEqual({ inline_keyboard: [] })
    bridge.stop()
  })

  it("routes a Reject tap to deny", async () => {
    const bridge = makeBridge()
    bridge.start()
    const outcome = (await parkHeld(registry, { cwd: tmp, toolName: "send_message", text: "?" })).outcome
    await until(() => tg.calls.length > 0)
    const reject = (tg.calls[0]!.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> })
      .inline_keyboard.flat()[1]!
    await bridge.handleUpdate(tap(reject.callback_data))
    await expect(outcome).resolves.toMatchObject({ decision: "deny", optionId: "reject_once" })
    bridge.stop()
  })

  it("refuses a tap from a user outside allowedUserIds and leaves the permission pending", async () => {
    const bridge = makeBridge()
    bridge.start()
    void parkHeld(registry, { cwd: tmp, toolName: "send_message", text: "?" })
    await until(() => tg.calls.length > 0)
    const allow = (tg.calls[0]!.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> })
      .inline_keyboard.flat()[0]!

    const res = await bridge.handleUpdate(tap(allow.callback_data, { userId: "666" }))
    expect(res).toEqual({ handled: true })
    expect(registry.listPendingPermissions()).toHaveLength(1)
    bridge.stop()
  })

  it("refuses a tap that comes from another chat", async () => {
    const bridge = makeBridge()
    bridge.start()
    void parkHeld(registry, { cwd: tmp, toolName: "send_message", text: "?" })
    await until(() => tg.calls.length > 0)
    const allow = (tg.calls[0]!.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> })
      .inline_keyboard.flat()[0]!
    await bridge.handleUpdate(tap(allow.callback_data, { chatId: "999" }))
    expect(registry.listPendingPermissions()).toHaveLength(1)
    bridge.stop()
  })

  it("survives a double tap and an unknown token without throwing", async () => {
    const bridge = makeBridge()
    bridge.start()
    const outcome = (await parkHeld(registry, { cwd: tmp, toolName: "send_message", text: "?" })).outcome
    await until(() => tg.calls.length > 0)
    const allow = (tg.calls[0]!.body.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> })
      .inline_keyboard.flat()[0]!
    await bridge.handleUpdate(tap(allow.callback_data))
    await outcome
    await expect(bridge.handleUpdate(tap(allow.callback_data))).resolves.toEqual({ handled: true })
    await expect(bridge.handleUpdate(tap("perm:deadbeef:a"))).resolves.toEqual({ handled: true })
    bridge.stop()
  })

  it("leaves non-permission updates alone", async () => {
    const bridge = makeBridge()
    expect(await bridge.handleUpdate({ message: { text: "hello", chat: { id: 1 } } })).toEqual({ handled: false })
    expect(await bridge.handleUpdate(tap("something-else"))).toEqual({ handled: false })
  })

  it("strips the buttons when the permission is resolved elsewhere (CLI / permissions_respond)", async () => {
    const bridge = makeBridge()
    bridge.start()
    void parkHeld(registry, { cwd: tmp, toolName: "send_message", text: "?" })
    await until(() => tg.calls.length > 0)
    const [pending] = registry.listPendingPermissions()
    await registry.respondPermission(pending!.id, { decision: "deny" })
    await until(() => tg.calls.some(c => c.method === "editMessageText"))
    expect(tg.calls.find(c => c.method === "editMessageText")?.body.reply_markup).toEqual({ inline_keyboard: [] })
    bridge.stop()
  })

  it("does not throw and keeps the permission pending and answerable when Telegram is unreachable", async () => {
    const bridge = makeBridge({ fetchImpl: (async () => { throw new Error("network down") }) as typeof fetch })
    bridge.start()
    const held = await parkHeld(registry, { cwd: tmp, toolName: "send_message", text: "?" })
    expect(registry.listPendingPermissions()).toHaveLength(1)
    // The ask stays answerable from the CLI: nothing about a broken Telegram closes it.
    await registry.respondPermission(held.pending.id, { decision: "approve" })
    await expect(held.outcome).resolves.toMatchObject({ decision: "approve" })
    bridge.stop()
  })

  it("refuses to exist without an allowlist of user ids", () => {
    expect(() => makeBridge({ allowedUserIds: [] })).toThrow(/allowedUserIds/)
  })
})
