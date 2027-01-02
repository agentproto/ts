/**
 * What the daemon keeps about a card it posted: which bot sent it, and to which chat. A page opened from such a card can
 * only be bound to a person if that receipt exists, so it has to be written at send time — the bot read from the very token
 * that carried the send, not the alias it came from, and the chat the message actually went to.
 *
 * A card written before receipts existed keeps working: it is still tracked, still answered, and simply carries no receipt.
 */

import { describe, expect, it } from "vitest"

import { createApprovalTelegramBridge } from "../approval-bridge.js"
import type { BridgeApprovalEvents, BridgeApprovalRecord, BridgeApprovalsEngine } from "../host.js"

function record(overrides: Partial<BridgeApprovalRecord> = {}): BridgeApprovalRecord {
  return {
    id: "apr_receipt",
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

type Stored = { approvalId: string; state: Record<string, unknown> }

function setup(opts: { token?: string; chatId?: string; restored?: Record<string, unknown> } = {}) {
  const rec = record()
  const stored: Stored[] = []
  let messageSeq = 0
  const decided: string[] = []
  const engine: BridgeApprovalsEngine = {
    get: id => (id === rec.id ? rec : undefined),
    decideByChannel: async (_id, decision) => {
      decided.push(decision)
      rec.status = decision === "approve" ? "approved" : "denied"
      rec.decision = { decision: rec.status, channel: "telegram", decidedAt: "2026-12-28T10:05:00Z" }
      return rec
    },
    putAdapterState: (approvalId, _adapterId, state) => {
      stored.push({ approvalId, state: state as Record<string, unknown> })
    },
    removeAdapterState: () => {},
    getAdapterState: () => undefined,
    listAdapterStates: () =>
      opts.restored === undefined ? [] : [{ approvalId: rec.id, adapterId: "telegram", state: opts.restored }],
  }
  const fetchImpl = (async (_url: string | URL | Request) => {
    messageSeq += 1
    return new Response(JSON.stringify({ ok: true, result: { message_id: messageSeq } }), { status: 200 })
  }) as typeof fetch
  const events: BridgeApprovalEvents = { onAny: () => () => {} }
  const bridge = createApprovalTelegramBridge({
    events,
    engine,
    telegramCreds: { read: async () => ({ token: opts.token ?? "123456:the-secret" }) },
    alias: "default",
    chatId: opts.chatId ?? "100",
    allowedUserIds: ["42"],
    ownerUserIds: ["42"],
    fetchImpl,
    announceOnRequested: false,
  })
  return { bridge, stored, decided, rec }
}

describe("the receipt a posted card leaves", () => {
  it("names the bot that sent it and the chat it went to", async () => {
    const { bridge, stored, rec } = setup()
    await bridge.announce(rec.id)

    expect(stored).toHaveLength(1)
    expect(stored[0]!.state.receipt).toMatchObject({ botId: "123456", chatId: "100", alias: "default" })
    expect((stored[0]!.state.receipt as { pageKey: string }).pageKey).toMatch(/^[a-f0-9]{16}$/)
  })

  it("names the bot of the chat in use, not a built-in default", async () => {
    const { bridge, stored, rec } = setup({ token: "987654:another-secret", chatId: "-100200" })
    await bridge.announce(rec.id)

    expect(stored[0]!.state.receipt).toMatchObject({ botId: "987654", chatId: "-100200", alias: "default" })
    expect((stored[0]!.state.receipt as { pageKey: string }).pageKey).toMatch(/^[a-f0-9]{16}$/)
  })

  it("leaves no receipt when the token names no bot, and the card still goes out", async () => {
    const { bridge, stored, rec } = setup({ token: "not-a-bot-token" })
    await bridge.announce(rec.id)

    expect(stored).toHaveLength(1)
    expect(stored[0]!.state.receipt).toBeUndefined()
    expect(stored[0]!.state.messageId).toBe(1)
  })

  it("keeps a card written before receipts existed answerable", async () => {
    const { bridge, decided, rec } = setup({
      restored: { token: "tok", ordinal: 1, messageId: 7, text: "A card from before", actions: { approve: true, refuse: true } },
    })
    bridge.start()

    const handled = await bridge.handleUpdate({
      callback_query: { id: "q1", from: { id: "42" }, message: { message_id: 7, chat: { id: "100" } }, data: "apr:tok:a" },
    })

    expect(handled).toEqual({ handled: true })
    expect(decided).toEqual(["approve"])
    expect(rec.status).toBe("approved")
  })
})
