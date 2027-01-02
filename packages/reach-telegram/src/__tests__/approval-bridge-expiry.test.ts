/**
 * An approval card must stop looking answerable as soon as its request has no
 * effect any more, even when the event that should say so never reached the
 * bridge: an approval that expired while the daemon was down is closed at the
 * next start, and one whose expiry event was lost is closed by the sweep.
 */

import { describe, expect, it, vi } from "vitest"

import { createApprovalTelegramBridge } from "../approval-bridge.js"
import type { BridgeApprovalEvents, BridgeApprovalRecord, BridgeApprovalsEngine } from "../host.js"

type Sent = { method: string; body: Record<string, unknown> }

function record(overrides: Partial<BridgeApprovalRecord> = {}): BridgeApprovalRecord {
  return {
    id: "apr_expiry",
    kind: "send",
    title: "Send the notice",
    preview: { summary: "A short summary" },
    status: "pending",
    channels: ["telegram"],
    requestedAt: "2027-01-01T21:49:00Z",
    expiresAt: "2027-01-01T21:59:00Z",
    requestedBy: { operator: true },
    ...overrides,
  }
}

function harness(opts: {
  rec: BridgeApprovalRecord
  stored?: { approvalId: string; state: unknown }[]
  reconcileMs?: number
}) {
  const sent: Sent[] = []
  let messageSeq = 0
  const removed: Array<{ id: string; adapter: string }> = []
  const engine: BridgeApprovalsEngine = {
    get: id => (id === opts.rec.id ? opts.rec : undefined),
    decideByChannel: async () => opts.rec,
    putAdapterState: () => {},
    removeAdapterState: (id, adapter) => {
      removed.push({ id, adapter })
    },
    getAdapterState: () => undefined,
    listAdapterStates: () => opts.stored ?? [],
  }
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = url.slice(url.lastIndexOf("/") + 1)
    sent.push({ method, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> })
    if (method === "sendMessage") {
      messageSeq += 1
      return new Response(JSON.stringify({ ok: true, result: { message_id: messageSeq } }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 })
  }) as unknown as typeof fetch
  const events: BridgeApprovalEvents = { onAny: () => () => {} }
  const errors: unknown[] = []
  const bridge = createApprovalTelegramBridge({
    events,
    engine,
    telegramCreds: { read: async () => ({ token: "T" }) },
    alias: "default",
    chatId: "100",
    allowedUserIds: ["42"],
    ownerUserIds: ["42"],
    fetchImpl,
    announceOnRequested: false,
    onError: err => errors.push(err),
    reconcileMs: opts.reconcileMs ?? 0,
  })
  const edits = () => sent.filter(s => s.method === "editMessageText")
  return { bridge, sent, edits, errors, removed }
}

const closedKeyboard = (edit: Sent | undefined): unknown =>
  (edit?.body.reply_markup as { inline_keyboard?: unknown } | undefined)?.inline_keyboard

describe("an approval card whose request is over", () => {
  it("is closed at the next start when the approval expired while the daemon was down", async () => {
    const rec = record({ status: "expired" })
    const h = harness({
      rec,
      stored: [{ approvalId: rec.id, state: { token: "tok", ordinal: 1, messageId: 7, text: "The card", actions: {} } }],
    })
    h.bridge.start()
    await vi.waitFor(() => expect(h.edits()).toHaveLength(1), { timeout: 2_000 })
    const [edit] = h.edits()
    expect(edit!.body.message_id).toBe(7)
    expect(closedKeyboard(edit)).toEqual([])
    expect(String(edit!.body.text)).toMatch(/Expired: nothing was approved\.$/)
    // The card is not replayed for ever: its state is removed.
    await vi.waitFor(() => expect(h.removed.map(r => r.id)).toEqual([rec.id]))
    h.bridge.stop()
  })

  it("is closed by the sweep when its expiry event never arrived", async () => {
    const rec = record()
    const h = harness({ rec, reconcileMs: 10 })
    await h.bridge.announce(rec.id)
    expect(h.edits()).toHaveLength(0)

    rec.status = "expired"
    h.bridge.start()
    await vi.waitFor(() => expect(h.edits()).toHaveLength(1), { timeout: 2_000 })
    expect(closedKeyboard(h.edits()[0])).toEqual([])
    expect(String(h.edits()[0]!.body.text)).toMatch(/Expired: nothing was approved\.$/)
    h.bridge.stop()
  })

  it("leaves a still-pending card alone", async () => {
    const rec = record()
    const h = harness({ rec, reconcileMs: 10 })
    await h.bridge.announce(rec.id)
    h.bridge.start()
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(h.edits()).toEqual([])
    h.bridge.stop()
  })
})
