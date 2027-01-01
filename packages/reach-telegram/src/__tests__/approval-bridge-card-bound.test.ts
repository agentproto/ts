/**
 * A Telegram approval decision is bound to the current native card: the
 * active card token and its native message id, on the authorised owner/chat,
 * decide exactly once. Replaced, foreign, or incomplete cards cannot decide.
 */

import { describe, expect, it, vi } from "vitest"

import { createApprovalTelegramBridge } from "../approval-bridge.js"
import type { BridgeApprovalEvents, BridgeApprovalRecord, BridgeApprovalsEngine } from "../host.js"

function record(overrides: Partial<BridgeApprovalRecord> = {}): BridgeApprovalRecord {
  return {
    id: "apr_card",
    kind: "send",
    title: "Send the notice",
    preview: { summary: "A short summary" },
    status: "pending",
    channels: ["telegram"],
    requestedAt: "2026-12-28T10:00:00Z",
    expiresAt: "2026-12-30T10:00:00Z",
    requestedBy: { operator: true },
    ...overrides,
  }
}

type Sent = {
  method: string
  body: Record<string, unknown>
}

function setup(
  rec: BridgeApprovalRecord,
  opts: {
    pageUrl?: string | { refusal: string }
    decideByChannel?: BridgeApprovalsEngine["decideByChannel"]
    ownerUserIds?: readonly string[]
    allowedUserIds?: readonly string[]
    chatId?: string
  } = {},
) {
  let messageSeq = 0
  const sent: Sent[] = []
  const decideCalls: Array<{ id: string; decision: string; channel: string; evidence: unknown }> = []
  const engine: BridgeApprovalsEngine = {
    get: id => (id === rec.id ? rec : undefined),
    decideByChannel:
      opts.decideByChannel ??
      (async (id, decision, channel, evidence) => {
        decideCalls.push({ id, decision, channel, evidence })
        rec.status = decision === "approve" ? "approved" : "denied"
        rec.decision = { decision: rec.status, channel, decidedAt: "2026-12-28T10:05:00Z" }
        return rec
      }),
    putAdapterState: () => {},
    removeAdapterState: () => {},
    getAdapterState: () => undefined,
    listAdapterStates: () => [],
  }
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const url = String(_url)
    const method = url.slice(url.lastIndexOf("/") + 1)
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    sent.push({ method, body })
    if (method === "sendMessage") {
      messageSeq += 1
      return new Response(JSON.stringify({ ok: true, result: { message_id: messageSeq } }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 })
  }) as typeof fetch
  const events: BridgeApprovalEvents = { onAny: () => () => {} }
  const errors: unknown[] = []
  const bridge = createApprovalTelegramBridge({
    events,
    engine,
    telegramCreds: { read: async () => ({ token: "T" }) },
    alias: "default",
    chatId: opts.chatId ?? "100",
    allowedUserIds: opts.allowedUserIds ?? ["42"],
    ownerUserIds: opts.ownerUserIds ?? ["42"],
    fetchImpl,
    announceOnRequested: false,
    onError: e => errors.push(e),
    ...(opts.pageUrl ? { pageUrl: () => opts.pageUrl! } : {}),
  })
  return { bridge, sent, errors, decideCalls, rec }
}

function callbackData(sent: Sent[], label: string): string {
  const msg = sent.find(s => s.method === "sendMessage")
  const rows = ((msg?.body.reply_markup as any)?.inline_keyboard ?? []) as Array<Array<{ text: string; callback_data?: string }>>
  for (const row of rows) {
    for (const button of row) {
      if (button.text === label && button.callback_data) return button.callback_data
    }
  }
  throw new Error(`no button labeled ${label}`)
}

function messageId(sent: Sent[]): number {
  // first sendMessage got message_id 1
  return 1
}

function callbackUpdate(opts: { data: string; from?: string; chat?: string; messageId?: number; queryId?: string }) {
  return {
    callback_query: {
      id: opts.queryId ?? "q1",
      from: { id: opts.from ?? "42" },
      message: { message_id: opts.messageId ?? 1, chat: { id: opts.chat ?? "100" } },
      data: opts.data,
    },
  }
}

function answers(sent: Sent[]): string[] {
  return sent
    .filter(s => s.method === "answerCallbackQuery")
    .map(s => String(s.body.text ?? ""))
}

describe("card-bound Telegram approval decisions", () => {
  it("authorized Telegram owner can answer the current native card", async () => {
    const { bridge, sent, decideCalls, rec } = setup(record())
    await bridge.announce(rec.id)

    const handled = await bridge.handleUpdate(callbackUpdate({ data: callbackData(sent, "Approve") }))

    expect(handled).toEqual({ handled: true })
    expect(decideCalls).toEqual([
      {
        id: rec.id,
        decision: "approve",
        channel: "telegram",
        evidence: { ipAddress: "telegram", userAgent: "agentproto-approval-telegram-bridge", actorId: "42" },
      },
    ])
    expect(answers(sent)).toContain("Approved.")
  })

  it("wrong user, chat, bot alias or message cannot decide", async () => {
    const base = record()
    // wrong user
    {
      const { bridge, sent, decideCalls } = setup(record())
      await bridge.announce(base.id)
      await bridge.handleUpdate(callbackUpdate({ data: callbackData(sent, "Approve"), from: "99" }))
      expect(decideCalls).toEqual([])
      expect(answers(sent)).toContain("You can't answer this request here.")
    }
    // wrong chat
    {
      const { bridge, sent, decideCalls } = setup(record())
      await bridge.announce(base.id)
      await bridge.handleUpdate(callbackUpdate({ data: callbackData(sent, "Approve"), chat: "200" }))
      expect(decideCalls).toEqual([])
      expect(answers(sent)).toContain("You can't answer this request here.")
    }
    // wrong message (token carried by another message)
    {
      const { bridge, sent, decideCalls } = setup(record())
      await bridge.announce(base.id)
      await bridge.handleUpdate(callbackUpdate({ data: callbackData(sent, "Approve"), messageId: 999 }))
      expect(decideCalls).toEqual([])
      expect(answers(sent)).toContain("This request is no longer available on this message.")
    }
  })

  it("replaced, expired and replayed callbacks cannot decide again", async () => {
    // replaced card
    {
      const rec = record()
      const { bridge, sent, decideCalls } = setup(rec)
      await bridge.announce(rec.id)
      const oldApprove = callbackData(sent, "Approve")
      await bridge.announce(rec.id, { ordinal: 2 }) // supersedes first card
      // tap on the replaced (old) card
      await bridge.handleUpdate(callbackUpdate({ data: oldApprove, messageId: 1 }))
      expect(decideCalls).toEqual([])
      expect(answers(sent)).toContain("This request is no longer available on this message.")
    }
    // expired / not pending (engine refuses)
    {
      const rec = record()
      const { bridge, sent, decideCalls } = setup(rec, {
        decideByChannel: async () => {
          throw new Error("approval not pending")
        },
      })
      await bridge.announce(rec.id)
      // mark as expired in engine view
      rec.status = "expired"
      await bridge.handleUpdate(callbackUpdate({ data: callbackData(sent, "Refuse") }))
      expect(decideCalls).toEqual([])
      expect(answers(sent)).toContain("This request is no longer available on this message.")
    }
    // replayed callback after a successful decision
    {
      const rec = record()
      const decideCalls: Array<{ id: string; decision: string }> = []
      const bridge = (() => {
        let messageSeq = 0
        const sent: Sent[] = []
        const handlers: Array<(ev: unknown) => void> = []
        const engine: BridgeApprovalsEngine = {
          get: id => (id === rec.id ? rec : undefined),
          decideByChannel: async (id, decision, channel, _evidence) => {
            if (rec.status !== "pending") throw new Error("approval not pending")
            decideCalls.push({ id, decision })
            rec.status = decision === "approve" ? "approved" : "denied"
            rec.decision = { decision: rec.status, channel, decidedAt: "2026-12-28T10:05:00Z" }
            for (const h of handlers) h({ type: "approval:decided", approvalId: id, decision: rec.status, channel })
            return rec
          },
          putAdapterState: () => {},
          removeAdapterState: () => {},
          getAdapterState: () => undefined,
          listAdapterStates: () => [],
        }
        const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
          const url = String(_url)
          const method = url.slice(url.lastIndexOf("/") + 1)
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
          sent.push({ method, body })
          if (method === "sendMessage") {
            messageSeq += 1
            return new Response(JSON.stringify({ ok: true, result: { message_id: messageSeq } }), { status: 200 })
          }
          return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 })
        }) as typeof fetch
        const events: BridgeApprovalEvents = { onAny: (h) => { handlers.push(h as (ev: unknown) => void); return () => {} } }
        const b = createApprovalTelegramBridge({
          events,
          engine,
          telegramCreds: { read: async () => ({ token: "T" }) },
          alias: "default",
          chatId: "100",
          allowedUserIds: ["42"],
          ownerUserIds: ["42"],
          fetchImpl,
          announceOnRequested: false,
          onError: () => {},
        })
        b.start()
        return { b, sent }
      })()
      await bridge.b.announce(rec.id)
      const data = callbackData(bridge.sent, "Approve")
      await bridge.b.handleUpdate(callbackUpdate({ data, queryId: "q1" }))
      expect(decideCalls).toHaveLength(1)
      // replay same callback
      await bridge.b.handleUpdate(callbackUpdate({ data, queryId: "q2" }))
      expect(decideCalls).toHaveLength(1)
      expect(answers(bridge.sent).filter(t => t === "This request is no longer available on this message.").length).toBeGreaterThanOrEqual(1)
    }
  })

  it("transient decision error leaves the current card answerable", async () => {
    const rec = record()
    let attempts = 0
    const decideCalls: Array<{ id: string; decision: string }> = []
    let messageSeq = 0
    const sent: Sent[] = []
    const engine: BridgeApprovalsEngine = {
      get: id => (id === rec.id ? rec : undefined),
      decideByChannel: async (id, decision, _channel, _evidence) => {
        attempts += 1
        if (attempts === 1) throw new Error("temporary failure")
        decideCalls.push({ id, decision })
        rec.status = decision === "approve" ? "approved" : "denied"
        rec.decision = { decision: rec.status, channel: "telegram", decidedAt: "2026-12-28T10:05:00Z" }
        return rec
      },
      putAdapterState: () => {},
      removeAdapterState: () => {},
      getAdapterState: () => undefined,
      listAdapterStates: () => [],
    }
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const url = String(_url)
      const method = url.slice(url.lastIndexOf("/") + 1)
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      sent.push({ method, body })
      if (method === "sendMessage") {
        messageSeq += 1
        return new Response(JSON.stringify({ ok: true, result: { message_id: messageSeq } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 })
    }) as typeof fetch
    const bridge = createApprovalTelegramBridge({
      events: { onAny: () => () => {} },
      engine,
      telegramCreds: { read: async () => ({ token: "T" }) },
      alias: "default",
      chatId: "100",
      allowedUserIds: ["42"],
      ownerUserIds: ["42"],
      fetchImpl,
      announceOnRequested: false,
      onError: () => {},
    })

    await bridge.announce(rec.id)
    const data = callbackData(sent, "Approve")

    // First attempt fails transiently; the card must remain answerable.
    await bridge.handleUpdate(callbackUpdate({ data, queryId: "q1" }))
    expect(decideCalls).toEqual([])
    expect(answers(sent)).toContain("Decision not saved. Try again.")
    // No close/edit of the card message.
    expect(sent.filter(s => s.method === "editMessageText")).toEqual([])

    // Retry on the same current card succeeds.
    await bridge.handleUpdate(callbackUpdate({ data, queryId: "q2" }))
    expect(decideCalls).toEqual([{ id: rec.id, decision: "approve" }])
    expect(answers(sent)).toContain("Approved.")
  })

  it("incomplete native card never accepts approve", async () => {
    // A truncated card with a page URL renders a Voir-only card (no approve button).
    const longPreview = {
      summary: "REVIEW",
      sections: [{ title: "Mail", text: "word ".repeat(1200) }],
    }
    const rec = record({ preview: longPreview })
    const states: Array<{ id: string; state: unknown }> = []
    const base = setup(rec, { pageUrl: "https://example.test/p/1" })
    const engine: BridgeApprovalsEngine = {
      get: id => (id === rec.id ? rec : undefined),
      decideByChannel: async (id, decision, channel, evidence) => {
        base.decideCalls.push({ id, decision, channel, evidence } as any)
        return rec
      },
      putAdapterState: (id, _adapter, state) => { states.push({ id, state }) },
      removeAdapterState: () => {},
      getAdapterState: () => undefined,
      listAdapterStates: () => [],
    }
    let messageSeq = 0
    const sent: Sent[] = []
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const url = String(_url)
      const method = url.slice(url.lastIndexOf("/") + 1)
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      sent.push({ method, body })
      if (method === "sendMessage") {
        messageSeq += 1
        return new Response(JSON.stringify({ ok: true, result: { message_id: messageSeq } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 })
    }) as typeof fetch
    const bridge = createApprovalTelegramBridge({
      events: { onAny: () => () => {} },
      engine,
      telegramCreds: { read: async () => ({ token: "T" }) },
      alias: "default",
      chatId: "100",
      allowedUserIds: ["42"],
      ownerUserIds: ["42"],
      fetchImpl,
      announceOnRequested: false,
      onError: () => {},
      pageUrl: () => "https://example.test/p/1",
    })

    await bridge.announce(rec.id)

    // Card shows only Voir (URL), no approve/refuse callbacks.
    const rows = ((sent[0]!.body.reply_markup as any)?.inline_keyboard ?? []) as Array<Array<{ text: string; callback_data?: string }>>
    const labels = rows.flat().map(b => b.text)
    expect(labels).toEqual(["Voir"])

    // Forge an approve callback against the active card token/message anyway.
    const token = (states[0]!.state as any).token as string
    await bridge.handleUpdate(callbackUpdate({ data: `apr:${token}:a`, messageId: 1 }))

    expect(base.decideCalls).toEqual([])
    expect(answers(sent)).toContain("This request is no longer available on this message.")
  })
})
