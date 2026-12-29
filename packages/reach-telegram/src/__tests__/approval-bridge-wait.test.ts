/**
 * Deferral buttons on a Telegram approval card: Telegram clips a button's text
 * instead of wrapping it, so each deferral gets a row of its own and an
 * over-long label is shortened with a visible ellipsis.
 */

import { describe, expect, it } from "vitest"

import { createApprovalTelegramBridge } from "../approval-bridge.js"
import type { BridgeApprovalRecord, BridgeApprovalsEngine, BridgeApprovalEvents } from "../host.js"

function fakeEngine(record: BridgeApprovalRecord): BridgeApprovalsEngine {
  return {
    get: id => (id === record.id ? record : undefined),
    decideByChannel: async () => record,
    putAdapterState: () => {},
    removeAdapterState: () => {},
    getAdapterState: () => undefined,
    listAdapterStates: () => [],
  }
}

describe("deferral buttons", () => {
  it("puts each deferral on its own row and shortens a long label with a visible ellipsis", async () => {
    const record: BridgeApprovalRecord = {
      id: "apr_invented",
      kind: "send",
      title: "Send the invented notice",
      preview: { summary: "A short summary" },
      status: "pending",
      channels: ["telegram"],
      requestedAt: "2026-12-28T10:00:00Z",
      expiresAt: "2026-12-30T10:00:00Z",
      requestedBy: { operator: true },
    }
    let sent: Record<string, unknown> | undefined
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      return new Response(JSON.stringify({ ok: true, result: { message_id: 9 } }), { status: 200 })
    }) as typeof fetch
    const events: BridgeApprovalEvents = { onAny: () => () => {} }
    const bridge = createApprovalTelegramBridge({
      events,
      engine: fakeEngine(record),
      telegramCreds: { read: async () => ({ token: "T" }) },
      alias: "default",
      chatId: "1",
      allowedUserIds: ["1"],
      fetchImpl,
      announceOnRequested: false,
      waitActions: {
        optionsFor: () => ({
          waitId: "fu_0123456789abcdef0123",
          options: [
            { id: "snooze:a", label: "Later: tomorrow" },
            { id: "snooze:b", label: "Later: in three whole days and a bit more" },
            { id: "drop", label: "Drop it" },
          ],
        }),
        answer: async () => ({ ok: true }),
      },
    })
    expect(await bridge.announce(record.id)).toEqual({ posted: true })
    const rows = (sent!.reply_markup as { inline_keyboard: Array<Array<{ text: string }>> }).inline_keyboard
    expect(rows.map(row => row.length)).toEqual([2, 1, 1, 1])
    const labels = rows.flat().map(button => button.text)
    expect(labels).toEqual(["Approve", "Refuse", "Later: tomorrow", "Later: in three whole days…", "Drop it"])
    for (const label of labels) expect(label.length).toBeLessThanOrEqual(28)
  })
})
