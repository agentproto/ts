/**
 * Every combination of the two settings, seen from the card the person receives — because the card is where a wrong answer
 * shows: one that promises a page the daemon refuses is a dead button, and one that explains a page it was never given has lost
 * the buttons it always had.
 *
 * The default installation has no `approvals.uiBaseUrl` and the page off, so the first row is the one every existing daemon
 * writes today: a card whose text and buttons are exactly the card this PR found. Rows that say "sentence" for a configured base
 * come from the link check that predates the page app (a base naming another app's page cannot show the request, so the card says
 * where the answer belongs), and are kept here so the whole table is visible at once.
 */
import { createApprovalTelegramBridge, type ApprovalTelegramBridgeOptions } from "@agentproto/reach-telegram"
import { describe, expect, it } from "vitest"

import { currentCardPage, withLegacyRefusal } from "../apps/approval-page-url.js"
import { installApprovalPageSettings, type ApprovalPageSettings } from "../apps/link-gate.js"

type Button = { text: string; url?: string; web_app?: { url: string }; callback_data?: string }
type Sent = { text: string; keyboard: Button[][] }

/** What a card can carry: no page at all, an address, or the sentence that says where the answer belongs. */
type Carried = "none" | "address" | "sentence"

const SESSION_CHAT = "@agentproto/session-chat"
const APP_PAGE_BASE = `https://me.example.com/d/route-9/apps/${SESSION_CHAT}/ui`
const CONSOLE = "https://me.example.com/approvals"
const UNUSABLE = "https://me.example.com/approvals?token=1"

const record = (preview: unknown, id = "apr_table") => ({
  id,
  kind: "send",
  title: "Send the invented notice",
  preview,
  status: "pending",
  channels: ["telegram"],
  requestedAt: "2026-12-28T10:00:00Z",
  expiresAt: "2026-12-30T10:00:00Z",
  requestedBy: { operator: true },
})

/** Each card carries a fresh token in its buttons; the token is not what these cases are about. */
const normalised = (sent: Sent[]): Sent[] =>
  sent.map(m => ({
    text: m.text.replace(/apr:[a-f0-9]+:/g, "apr:TOKEN:"),
    keyboard: m.keyboard.map(row =>
      row.map(b => ({ ...b, ...(b.callback_data ? { callback_data: b.callback_data.replace(/apr:[a-f0-9]+:/g, "apr:TOKEN:") } : {}) })),
    ),
  }))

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

async function withSettings<T>(live: ApprovalPageSettings | "unreadable", run: () => Promise<T>): Promise<T> {
  const restore = installApprovalPageSettings(async () => {
    if (live === "unreadable") throw new Error("unreadable")
    return live
  })
  try {
    return await run()
  } finally {
    restore()
  }
}

const SHORT = { summary: "Run the emulator server" }
const PAGE_ONLY = { presentation: "webview", summary: "Run the emulator server" }

const carriedOf = (page: unknown): Carried => (page === undefined ? "none" : "url" in (page as object) ? "address" : "sentence")

const TABLE: Array<{ base: string | undefined; pageDecides: boolean; unreadable?: boolean; carried: Carried; why: string }> = [
  { base: undefined, pageDecides: false, carried: "none", why: "the default installation: no page, nothing to say" },
  { base: undefined, pageDecides: true, carried: "sentence", why: "the page is promised, so a card without an address says where to answer" },
  { base: APP_PAGE_BASE, pageDecides: false, carried: "sentence", why: "a base naming another app's page cannot show the request (the link check of an earlier PR)" },
  { base: APP_PAGE_BASE, pageDecides: true, carried: "address", why: "the page app, on the operator's own host and device route" },
  { base: CONSOLE, pageDecides: false, carried: "address", why: "the operator's own console, as before this app existed" },
  { base: CONSOLE, pageDecides: true, carried: "sentence", why: "the page app has no address here, so nothing is promised" },
  { base: UNUSABLE, pageDecides: false, carried: "none", why: "an address the link builder refuses is no address" },
  { base: UNUSABLE, pageDecides: true, carried: "sentence", why: "the page is promised and cannot be addressed" },
  { base: undefined, pageDecides: false, unreadable: true, carried: "none", why: "an unreadable read is not a refusal: the card is the card it was" },
]

describe("what a card carries, for every combination of the page's settings", () => {
  it.each(TABLE)("base $base, pageDecides $pageDecides$unreadable: $carried — $why", async row => {
    const live = row.unreadable === true ? "unreadable" : { uiBaseUrl: row.base, pageDecides: row.pageDecides }
    await withSettings(live, async () => {
      expect(carriedOf(await currentCardPage("apr_table"))).toBe(row.carried)
    })
  })

  it.each(TABLE)("an ordinary card keeps its own shape: base $base, pageDecides $pageDecides$unreadable", async row => {
    const live = row.unreadable === true ? "unreadable" : { uiBaseUrl: row.base, pageDecides: row.pageDecides }
    await withSettings(live, async () => {
      const sent = await post(SHORT, wired)
      const bare = await post(SHORT, {})
      // The two answers of an ordinary card, in one message and one row — unless a sentence took their place.
      if (row.carried === "sentence") {
        expect(sent).not.toEqual(bare)
        expect(sent[0]!.text).toContain("sent here in full")
        expect(sent[0]!.keyboard.flat().map(b => b.text)).toEqual(["Approve", "Refuse"])
      } else {
        expect(normalised(sent)).toEqual(normalised(bare))
      }
    })
  })

  it.each(TABLE)("a card that needs the page carries it, or falls back: base $base, pageDecides $pageDecides$unreadable", async row => {
    const live = row.unreadable === true ? "unreadable" : { uiBaseUrl: row.base, pageDecides: row.pageDecides }
    await withSettings(live, async () => {
      const sent = await post(PAGE_ONLY, wired)
      const buttons = sent.flatMap(m => m.keyboard.flat())
      if (row.carried === "address") {
        expect(buttons.filter(b => b.text === "Voir")).toHaveLength(1)
        return
      }
      // No page can show it: the request goes out in full, never behind a button to nowhere, and the card says where it is
      // answered instead of offering a decision the chat cannot take.
      expect(buttons.filter(b => b.text === "Voir")).toHaveLength(0)
      expect(buttons.filter(b => b.text === "Approve" || b.text === "Refuse")).toHaveLength(0)
      expect(sent.map(m => m.text).join("\n")).toMatch(/Cannot be decided from Telegram|not decided from Telegram/)
    })
  })
})
