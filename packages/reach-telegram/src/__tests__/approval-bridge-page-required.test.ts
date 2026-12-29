/**
 * A request that must be reviewed on the approval page never gets an Approve
 * button in the chat when no page address is available, and a full-text
 * fallback that lost or cut a fragment offers no decision either.
 */

import { describe, expect, it } from "vitest"

import { createApprovalTelegramBridge } from "../approval-bridge.js"
import type { BridgeApprovalEvents, BridgeApprovalRecord, BridgeApprovalsEngine } from "../host.js"

function record(preview: unknown): BridgeApprovalRecord {
  return {
    id: "apr_invented",
    kind: "send",
    title: "Send the invented notice",
    preview,
    status: "pending",
    channels: ["telegram"],
    requestedAt: "2026-12-28T10:00:00Z",
    expiresAt: "2026-12-30T10:00:00Z",
    requestedBy: { operator: true },
  }
}

function setup(rec: BridgeApprovalRecord, opts: { pageUrl?: string; failWhenTextHas?: string } = {}) {
  const engine: BridgeApprovalsEngine = {
    get: id => (id === rec.id ? rec : undefined),
    decideByChannel: async () => rec,
    putAdapterState: () => {},
    removeAdapterState: () => {},
    getAdapterState: () => undefined,
    listAdapterStates: () => [],
  }
  const sent: Array<{ text: string; keyboard: Array<Array<{ text: string }>> }> = []
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      text?: string
      reply_markup?: { inline_keyboard: Array<Array<{ text: string }>> }
    }
    if (opts.failWhenTextHas && body.text?.includes(opts.failWhenTextHas)) {
      return new Response(JSON.stringify({ ok: false, description: "boom" }), { status: 400 })
    }
    sent.push({ text: body.text ?? "", keyboard: body.reply_markup?.inline_keyboard ?? [] })
    return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), { status: 200 })
  }) as typeof fetch
  const events: BridgeApprovalEvents = { onAny: () => () => {} }
  const errors: unknown[] = []
  const bridge = createApprovalTelegramBridge({
    events,
    engine,
    telegramCreds: { read: async () => ({ token: "T" }) },
    alias: "default",
    chatId: "1",
    allowedUserIds: ["1"],
    fetchImpl,
    announceOnRequested: false,
    onError: e => errors.push(e),
    ...(opts.pageUrl ? { pageUrl: () => opts.pageUrl } : {}),
  })
  return { bridge, sent, errors }
}

const labels = (kb: Array<Array<{ text: string }>>) => kb.flat().map(b => b.text)
const decisionButtons = (all: Array<{ keyboard: Array<Array<{ text: string }>> }>) =>
  all.flatMap(m => labels(m.keyboard)).filter(t => t === "Approve" || t === "Refuse")

describe("a page-required request with no page address", () => {
  it("webview: a notice only, no Approve or Refuse anywhere", async () => {
    const rec = record({ presentation: "webview", summary: "Short", sections: [{ title: "Mail", text: "Hello" }] })
    const { bridge, sent } = setup(rec)
    expect(await bridge.announce(rec.id)).toEqual({ posted: true, fallback: "approval-page-required" })
    expect(sent).toHaveLength(1)
    expect(decisionButtons(sent)).toEqual([])
    expect(sent[0]!.text).toContain("Open the approval page to decide")
    expect(sent[0]!.text).toContain("cannot be approved or refused from Telegram")
  })

  it("files the chat does not receive: the same notice, no decision button", async () => {
    const rec = record({ summary: "Short", attachments: ["/tmp/invented-a.pdf"] })
    const { bridge, sent } = setup(rec)
    const result = await bridge.announce(rec.id)
    expect(result).toEqual({ posted: true, fallback: "approval-page-required" })
    expect(decisionButtons(sent)).toEqual([])
  })

  it("with a page address: only Voir (unchanged)", async () => {
    const rec = record({ presentation: "webview", summary: "Short" })
    const { bridge, sent } = setup(rec, { pageUrl: "https://example.test/p/1" })
    expect(await bridge.announce(rec.id)).toEqual({ posted: true })
    expect(labels(sent[0]!.keyboard)).toEqual(["Voir"])
  })
})

describe("the full-text fallback (card cut, no page address)", () => {
  const longPreview = (marker: string, chars: number) => ({
    summary: marker,
    sections: [{ title: "Mail", text: "word ".repeat(Math.ceil(chars / 5)) }],
  })

  it("everything reached the chat: Approve and Refuse on the last message (unchanged)", async () => {
    const rec = record(longPreview("INTACT", 6000))
    const { bridge, sent } = setup(rec)
    expect(await bridge.announce(rec.id)).toEqual({ posted: true, fallback: "approval-page-unavailable" })
    expect(sent.length).toBeGreaterThan(1)
    expect(labels(sent[sent.length - 1]!.keyboard)).toEqual(expect.arrayContaining(["Approve", "Refuse"]))
  })

  it("a fragment failed to send: no decision button, and it says so", async () => {
    const rec = record(longPreview("LOSTFRAG", 6000))
    const { bridge, sent, errors } = setup(rec, { failWhenTextHas: "LOSTFRAG" })
    await bridge.announce(rec.id)
    expect(errors.length).toBeGreaterThan(0)
    expect(decisionButtons(sent)).toEqual([])
    expect(sent[sent.length - 1]!.text).toContain("Not approvable here")
  })

  it("a request too big for the message cap: no decision button", async () => {
    const rec = record(longPreview("HUGE", 80000))
    const { bridge, sent } = setup(rec)
    await bridge.announce(rec.id)
    expect(decisionButtons(sent)).toEqual([])
    expect(sent[sent.length - 1]!.text).toContain("Not approvable here")
  })
})
