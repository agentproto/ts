/**
 * A Telegram permission card must stop looking answerable as soon as its
 * request has no effect any more: expired, cancelled with its session, or
 * answered elsewhere. The card is closed (buttons stripped, one line added) on
 * the event, by the sweep when no event arrived, and at the next `start()` when
 * the daemon was down in between. A tap on a dead card answers and decides
 * nothing.
 */

import { describe, expect, it, vi } from "vitest"

import {
  createPermissionTelegramBridge,
  DEAD_CARD_ANSWER,
  type PermissionCardStore,
  type StoredPermissionCard,
} from "../permission-bridge.js"
import type { BridgePendingPermission, BridgePermissionEvent } from "../host.js"

type Sent = { method: string; body: Record<string, unknown> }

const pending = (id: string, alias?: string): BridgePendingPermission => ({
  id,
  sessionId: "sess_1",
  toolName: "mcp_imported_call",
  text: "Allow this call?",
  ...(alias ? { rawInput: { alias, args: {} } } : {}),
})

/** A Telegram that records every call, and can refuse one method. */
function telegram(fail?: { method: string; description?: string }) {
  const sent: Sent[] = []
  let messageSeq = 0
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = url.slice(url.lastIndexOf("/") + 1)
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    sent.push({ method, body })
    if (fail?.method === method) {
      return new Response(JSON.stringify({ ok: false, description: fail.description ?? "boom" }), { status: 400 })
    }
    if (method === "sendMessage") {
      messageSeq += 1
      return new Response(JSON.stringify({ ok: true, result: { message_id: messageSeq } }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 })
  }) as unknown as typeof fetch
  return { sent, fetchImpl }
}

function memoryStore(initial: readonly StoredPermissionCard[] = []) {
  const saves: StoredPermissionCard[][] = []
  let cards: StoredPermissionCard[] = [...initial]
  const store: PermissionCardStore = {
    load: async () => [...cards],
    save: async next => {
      cards = [...next]
      saves.push(cards)
    },
  }
  return { store, saves, current: () => cards }
}

function harness(opts: {
  inbox?: BridgePendingPermission[]
  store?: ReturnType<typeof memoryStore>
  telegram?: ReturnType<typeof telegram>
  reconcileMs?: number
}) {
  const inbox = [...(opts.inbox ?? [])]
  const handlers: Array<(ev: { type: string }) => void> = []
  const decided: Array<{ id: string; decision: string }> = []
  const errors: unknown[] = []
  const tg = opts.telegram ?? telegram()
  const bridge = createPermissionTelegramBridge({
    events: {
      onAny: handler => {
        handlers.push(handler)
        return () => {}
      },
    },
    registry: {
      listPendingPermissions: () => inbox.map(p => ({ ...p })),
      respondPermission: async (id, input) => {
        const at = inbox.findIndex(p => p.id === id)
        if (at === -1) return { ok: false }
        inbox.splice(at, 1)
        decided.push({ id, decision: input.decision })
        return { ok: true }
      },
    },
    telegramCreds: { read: async () => ({ token: "T" }) },
    alias: "default",
    chatId: "100",
    allowedUserIds: ["42"],
    fetchImpl: tg.fetchImpl,
    onError: err => errors.push(err),
    reconcileMs: opts.reconcileMs ?? 0,
    ...(opts.store ? { cards: opts.store.store } : {}),
  })
  /** The inbox losing a request, the way a daemon-side cancellation does it. */
  const forget = (id: string) => {
    const at = inbox.findIndex(p => p.id === id)
    if (at !== -1) inbox.splice(at, 1)
  }
  const emit = (ev: BridgePermissionEvent) => handlers.forEach(handler => handler(ev as { type: string }))
  const edits = () => tg.sent.filter(s => s.method === "editMessageText")
  const answers = () => tg.sent.filter(s => s.method === "answerCallbackQuery").map(s => String(s.body.text))
  return { bridge, inbox, tg, errors, decided, forget, emit, edits, answers }
}

const closedKeyboard = (edit: Sent | undefined): unknown =>
  (edit?.body.reply_markup as { inline_keyboard?: unknown } | undefined)?.inline_keyboard

const tap = (data: string, messageId = 1) => ({
  callback_query: { id: "q1", from: { id: "42" }, message: { message_id: messageId, chat: { id: "100" } }, data },
})

/** The callback token of the card that was posted. */
function tokenOf(sent: Sent[]): string {
  const message = sent.find(s => s.method === "sendMessage")
  const rows = ((message?.body.reply_markup as { inline_keyboard?: Array<Array<{ callback_data?: string }>> })
    ?.inline_keyboard ?? []) as Array<Array<{ callback_data?: string }>>
  const data = rows.flat()[0]?.callback_data
  if (!data) throw new Error("no button on the card")
  return data.slice("perm:".length).split(":")[0]!
}

describe("a permission card whose request goes away", () => {
  it("closes on the cancellation event, buttons stripped, one line in their place", async () => {
    const h = harness({ inbox: [pending("per_1", "retro-emulator")] })
    h.bridge.start()
    await h.bridge.announce("per_1")
    expect(String(h.tg.sent[0]!.body.text)).toContain("retro-emulator")
    expect(h.edits()).toHaveLength(0)

    h.emit({
      type: "session:permission-resolved",
      sessionId: "sess_1",
      permissionId: "per_1",
      decision: "cancelled",
      ts: "",
    })

    await vi.waitFor(() => expect(h.edits()).toHaveLength(1))
    const [edit] = h.edits()
    expect(closedKeyboard(edit)).toEqual([])
    expect(String(edit!.body.text)).toMatch(/Expired or cancelled: nothing was launched\.$/)
    expect(edit!.body.message_id).toBe(1)
    expect(h.errors).toEqual([])
  })

  it("says it was answered elsewhere when it was, not that it expired", async () => {
    const h = harness({ inbox: [pending("per_2")] })
    h.bridge.start()
    await h.bridge.announce("per_2")
    h.emit({
      type: "session:permission-resolved",
      sessionId: "sess_1",
      permissionId: "per_2",
      decision: "approve",
      ts: "",
    })
    await vi.waitFor(() => expect(h.edits()).toHaveLength(1))
    expect(String(h.edits()[0]!.body.text)).toMatch(/Resolved elsewhere: approve\.$/)
  })

  it("closes by itself when the request leaves the inbox without any event", async () => {
    const h = harness({ inbox: [pending("per_3")], reconcileMs: 10 })
    await h.bridge.announce("per_3")
    h.bridge.start()
    h.forget("per_3")
    await vi.waitFor(() => expect(h.edits()).toHaveLength(1), { timeout: 2_000 })
    expect(closedKeyboard(h.edits()[0])).toEqual([])
    expect(String(h.edits()[0]!.body.text)).toMatch(/No longer pending\.$/)
    h.bridge.stop()
  })

  it("leaves a still-pending card alone on a sweep", async () => {
    const h = harness({ inbox: [pending("per_4")] })
    await h.bridge.announce("per_4")
    await h.bridge.reconcile()
    expect(h.edits()).toEqual([])
  })
})

describe("a daemon restart between the card and its expiry", () => {
  it("closes the card at the next start when the request is gone", async () => {
    const store = memoryStore()
    const first = harness({ inbox: [pending("per_5", "retro-emulator")], store })
    first.bridge.start()
    await first.bridge.announce("per_5")
    expect(store.current()).toHaveLength(1)
    expect(store.current()[0]).toMatchObject({ permissionId: "per_5", messageId: 1 })
    first.bridge.stop()

    // The daemon comes back; the request was decided while it was down.
    const second = harness({ store })
    second.bridge.start()
    await vi.waitFor(() => expect(second.edits()).toHaveLength(1), { timeout: 2_000 })
    expect(String(second.edits()[0]!.body.text)).toMatch(/No longer pending\.$/)
    expect(closedKeyboard(second.edits()[0])).toEqual([])
    await vi.waitFor(() => expect(store.current()).toEqual([]))
    second.bridge.stop()
  })

  it("tracks the card again when the request is still pending, so a tap on it still answers", async () => {
    const store = memoryStore()
    const first = harness({ inbox: [pending("per_6")], store })
    first.bridge.start()
    await first.bridge.announce("per_6")
    const token = tokenOf(first.tg.sent)
    const savesBefore = store.saves.length
    first.bridge.stop()

    const second = harness({ inbox: [pending("per_6")], store })
    second.bridge.start()
    await vi.waitFor(() => expect(store.saves.length).toBeGreaterThan(savesBefore), { timeout: 2_000 })
    expect(second.edits()).toEqual([])

    const result = await second.bridge.handleUpdate(tap(`perm:${token}:a`))
    expect(result.handled).toBe(true)
    expect(second.decided).toEqual([{ id: "per_6", decision: "approve" }])
    expect(second.edits()).toHaveLength(1)
    expect(String(second.edits()[0]!.body.text)).toMatch(/Allowed once\.$/)
    expect(store.current()).toEqual([])
  })
})

describe("a card nobody can close any more", () => {
  it("drops a message deleted in the chat instead of retrying it for ever", async () => {
    const store = memoryStore()
    const tg = telegram({ method: "editMessageText", description: "Bad Request: message to edit not found" })
    const h = harness({ inbox: [pending("per_7")], store, telegram: tg })
    await h.bridge.announce("per_7")
    expect(store.current()).toHaveLength(1)

    h.forget("per_7")
    await h.bridge.reconcile()
    await h.bridge.reconcile()

    expect(h.edits()).toHaveLength(1)
    expect(h.errors).toEqual([])
    expect(store.current()).toEqual([])
  })

  it("answers a tap on a dead card with what happened, and decides nothing", async () => {
    const h = harness({ inbox: [pending("per_8")] })
    const result = await h.bridge.handleUpdate(tap("perm:deadbeef:a"))
    expect(result.handled).toBe(true)
    expect(h.decided).toEqual([])
    expect(h.answers()).toEqual([DEAD_CARD_ANSWER])
  })
})

describe("a card that cannot be sent", () => {
  it("rejects, tracks nothing and remembers nothing", async () => {
    const store = memoryStore()
    const tg = telegram({ method: "sendMessage", description: "Too Many Requests" })
    const h = harness({ inbox: [pending("per_9")], store, telegram: tg })
    await expect(h.bridge.announce("per_9")).rejects.toThrow(/telegram sendMessage failed/)
    await h.bridge.reconcile()
    expect(store.saves).toEqual([])
    expect(h.edits()).toEqual([])
  })

  it("posts once the chat is reachable again", async () => {
    const store = memoryStore()
    const failing = harness({ inbox: [pending("per_10")], store, telegram: telegram({ method: "sendMessage" }) })
    await expect(failing.bridge.announce("per_10")).rejects.toThrow()
    const working = harness({ inbox: [pending("per_10")], store })
    expect(await working.bridge.announce("per_10")).toEqual({ posted: true })
    expect(store.current()).toHaveLength(1)
  })
})

describe("what the store keeps", () => {
  it("is exactly the open cards, and an empty list once they are closed", async () => {
    const store = memoryStore()
    const h = harness({ inbox: [pending("per_11"), pending("per_12")], store })
    await h.bridge.announce("per_11")
    await h.bridge.announce("per_12")
    expect(store.current().map(c => c.permissionId)).toEqual(["per_11", "per_12"])
    expect(store.current().every(c => c.token.length > 0 && c.messageId > 0 && c.text.length > 0)).toBe(true)

    h.forget("per_11")
    h.forget("per_12")
    await h.bridge.reconcile()
    expect(store.current()).toEqual([])
  })

  it("skips a damaged entry instead of trusting it", async () => {
    const store = memoryStore([
      { permissionId: "per_13", token: "", messageId: 1, text: "x" },
      { permissionId: "per_14", token: "tok", messageId: 2, text: "kept", scope: JSON.stringify(["default", "100", "T"]) },
    ])
    const h = harness({ store })
    h.bridge.start()
    await vi.waitFor(() => expect(h.edits()).toHaveLength(1), { timeout: 2_000 })
    // Only the well-formed one was closed, at its own message id.
    expect(h.edits()[0]!.body.message_id).toBe(2)
    h.bridge.stop()
  })
})
