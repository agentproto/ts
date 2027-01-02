/**
 * The button a card carries to the approval page: a Mini App button when that page can decide, so the page opens inside
 * Telegram with the opener's identity, and only in a private chat — the one place Telegram opens one.
 */

import { describe, expect, it } from "vitest"

import { createApprovalTelegramBridge } from "../approval-bridge.js"
import type { BridgeApprovalEvents, BridgeApprovalRecord, BridgeApprovalsEngine } from "../host.js"

function record(preview: unknown): BridgeApprovalRecord {
  return {
    id: "apr_button",
    kind: "send",
    title: "Run the invented program",
    preview,
    status: "pending",
    channels: ["telegram"],
    requestedAt: "2026-12-28T10:00:00Z",
    expiresAt: "2026-12-30T10:00:00Z",
    requestedBy: { operator: true },
  }
}

type Button = { text: string; url?: string; web_app?: { url: string } }

function setup(rec: BridgeApprovalRecord, opts: { pageUrl: string; pageDecides?: boolean; chatId: string }) {
  const keyboards: Button[][] = []
  let messageSeq = 0
  const engine: BridgeApprovalsEngine = {
    get: id => (id === rec.id ? rec : undefined),
    decideByChannel: async () => rec,
    putAdapterState: () => {},
    removeAdapterState: () => {},
    getAdapterState: () => undefined,
    listAdapterStates: () => [],
  }
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { reply_markup?: { inline_keyboard?: Button[][] } }
    keyboards.push((body.reply_markup?.inline_keyboard ?? []).flat())
    messageSeq += 1
    return new Response(JSON.stringify({ ok: true, result: { message_id: messageSeq } }))
  }) as typeof fetch
  const events: BridgeApprovalEvents = { onAny: () => () => {} }
  const bridge = createApprovalTelegramBridge({
    events,
    engine,
    telegramCreds: { read: async () => ({ token: "123456:secret" }) },
    alias: "default",
    chatId: opts.chatId,
    allowedUserIds: ["42"],
    ownerUserIds: ["42"],
    fetchImpl,
    announceOnRequested: false,
    // The daemon hands back the address and whether the page decides as one value, from one read of its settings.
    pageUrl: () => (opts.pageDecides === undefined ? opts.pageUrl : { url: opts.pageUrl, decides: opts.pageDecides }),
  })
  return { bridge, keyboards }
}

const PAGE = "https://pages.example.test/apps/@agentproto%2Fapprovals/ui/?approval=apr_button"
const NEEDS_PAGE = { presentation: "webview", summary: "Short" }

describe("the button to the approval page", () => {
  it("is a Mini App button when the page decides, in a private chat", async () => {
    const rec = record(NEEDS_PAGE)
    const { bridge, keyboards } = setup(rec, { pageUrl: PAGE, pageDecides: true, chatId: "42" })
    await bridge.announce(rec.id)

    const button = keyboards[0]![0] as { text: string; web_app: { url: string } }
    expect(button.text).toBe("Voir")
    // The address carries the value of this card, and nothing else changes in it.
    const url = new URL(button.web_app.url)
    expect(`${url.origin}${url.pathname}`).toBe(new URL(PAGE).origin + new URL(PAGE).pathname)
    expect(url.searchParams.get("approval")).toBe("apr_button")
    expect(url.searchParams.get("k")).toMatch(/^[a-f0-9]{16}$/)
  })

  it("stays a plain link when the page only reads", async () => {
    const rec = record(NEEDS_PAGE)
    const { bridge, keyboards } = setup(rec, { pageUrl: PAGE, pageDecides: false, chatId: "42" })
    await bridge.announce(rec.id)

    expect(keyboards[0]).toEqual([{ text: "Voir", url: PAGE }])
  })

  it("never asks Telegram for a Mini App button outside a private chat", async () => {
    const rec = record(NEEDS_PAGE)
    const { bridge, keyboards } = setup(rec, { pageUrl: PAGE, pageDecides: true, chatId: "-100200" })
    await bridge.announce(rec.id)

    expect(keyboards[0]).toEqual([{ text: "Voir", url: PAGE }])
  })

  it("leaves a card that needs no page alone", async () => {
    const rec = record({ summary: "Short" })
    const { bridge, keyboards } = setup(rec, { pageUrl: PAGE, pageDecides: true, chatId: "42" })
    await bridge.announce(rec.id)

    expect(keyboards[0]!.map(b => b.text)).toEqual(["Approve", "Refuse"])
  })
})
