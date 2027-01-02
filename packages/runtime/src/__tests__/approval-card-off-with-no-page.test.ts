/**
 * With the page switched off, a card must be the card it always was — even though the daemon now asks the page's settings for
 * every announcement.
 *
 * `cardPageUrl` answers `undefined` when there is no page to name (no `approvals.uiBaseUrl`, the default of any installation, or
 * an address the link builder refuses). That answer means "no page", not "a page that refuses": turning it into the "sent here in
 * full" sentence would push every card, however short, through the full-text path, and the setting being off would stop being
 * invisible. Each case here builds the daemon's own composition and compares it, message for message, with a bridge that was given
 * no page at all.
 */
import { createApprovalTelegramBridge, type ApprovalTelegramBridgeOptions } from "@agentproto/reach-telegram"
import { describe, expect, it } from "vitest"

import { currentCardPage, withLegacyRefusal } from "../apps/approval-page-url.js"
import { installApprovalPageSettings, type ApprovalPageSettings } from "../apps/link-gate.js"

type Button = { text: string; url?: string; web_app?: { url: string }; callback_data?: string }
type Sent = { text: string; keyboard: Button[][] }

/** Each card carries a fresh token in its buttons; the token is not what these cases are about. */
const normalised = (sent: Sent[]): Sent[] =>
  sent.map(m => ({
    text: m.text.replace(/apr:[a-f0-9]+:/g, "apr:TOKEN:"),
    keyboard: m.keyboard.map(row => row.map(b => ({ ...b, ...(b.callback_data ? { callback_data: b.callback_data.replace(/apr:[a-f0-9]+:/g, "apr:TOKEN:") } : {}) }))),
  }))

const record = (preview: unknown) => ({
  id: "apr_off",
  kind: "send",
  title: "Send the invented notice",
  preview,
  status: "pending",
  channels: ["telegram"],
  requestedAt: "2026-12-28T10:00:00Z",
  expiresAt: "2026-12-30T10:00:00Z",
  requestedBy: { operator: true },
})

/** Sends one card through a bridge and returns exactly what reached the chat. */
async function post(preview: unknown, page: { pageUrl?: ApprovalTelegramBridgeOptions["pageUrl"] }): Promise<Sent[]> {
  const rec = record(preview)
  const sent: Sent[] = []
  const engine = {
    get: (id: string) => (id === rec.id ? rec : undefined),
    decideByChannel: async () => rec,
    putAdapterState: () => {},
    removeAdapterState: () => {},
    getAdapterState: () => undefined,
    listAdapterStates: () => [],
  }
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string; reply_markup?: { inline_keyboard?: Button[][] } }
    sent.push({ text: body.text ?? "", keyboard: body.reply_markup?.inline_keyboard ?? [] })
    return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }))
  }) as typeof fetch
  const bridge = createApprovalTelegramBridge({
    events: { onAny: () => () => {} },
    engine,
    telegramCreds: { read: async () => ({ token: "123456:secret" }) },
    alias: "default",
    chatId: "42",
    allowedUserIds: ["42"],
    ownerUserIds: ["42"],
    fetchImpl,
    announceOnRequested: false,
    ...page,
  } as unknown as ApprovalTelegramBridgeOptions)
  await bridge.announce(rec.id)
  return sent
}

/** The daemon's own composition (`index.ts`): one read for the role and the address, the host's link policy in front. */
const wired = { pageUrl: async (approvalId: string) => withLegacyRefusal(await currentCardPage(approvalId), undefined) }

async function withSettings<T>(live: ApprovalPageSettings, run: () => Promise<T>): Promise<T> {
  const restore = installApprovalPageSettings(async () => live)
  try {
    return await run()
  } finally {
    restore()
  }
}

const SHORT = { summary: "Run the emulator server" }
const LONG = { summary: "A very long request ".repeat(400) }

describe("a card with the page switched off and no page to name", () => {
  it("is the card it always was: same text, same buttons, no sentence about a page", async () => {
    await withSettings({ pageDecides: false }, async () => {
      const wiredCard = await post(SHORT, wired)
      const bareCard = await post(SHORT, {})
      expect(normalised(wiredCard)).toEqual(normalised(bareCard))
      expect(wiredCard).toHaveLength(1)
      expect(wiredCard[0]!.keyboard.flat().map(b => b.text)).toEqual(["Approve", "Refuse"])
      expect(wiredCard[0]!.text).not.toContain("sent here in full")
    })
  })

  it("sends a cut request as the same succession of messages as before", async () => {
    await withSettings({ pageDecides: false }, async () => {
      const wiredCard = await post(LONG, wired)
      const bareCard = await post(LONG, {})
      expect(normalised(wiredCard)).toEqual(normalised(bareCard))
      expect(wiredCard.length).toBeGreaterThan(1)
    })
  })

  it("treats an address the link builder refuses as no address at all", async () => {
    await withSettings({ pageDecides: false, uiBaseUrl: "https://me.example.com/console?token=1" }, async () => {
      const wiredCard = await post(SHORT, wired)
      const bareCard = await post(SHORT, {})
      expect(normalised(wiredCard)).toEqual(normalised(bareCard))
      expect(wiredCard[0]!.keyboard.flat().map(b => b.text)).toEqual(["Approve", "Refuse"])
    })
  })
})
