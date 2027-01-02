/**
 * A request that must be reviewed on the approval page never gets an Approve
 * button in the chat when no page address is available, and a full-text
 * fallback that lost or cut a fragment offers no decision either.
 */

import { describe, expect, it } from "vitest"

import { createApprovalTelegramBridge } from "../approval-bridge.js"
import { htmlToPlain } from "../approval-card-text.js"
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

function setup(rec: BridgeApprovalRecord, opts: { pageUrl?: string | { refusal: string }; failWhenTextHas?: string; rejectHtml?: boolean; pageDecides?: boolean } = {}) {
  const engine: BridgeApprovalsEngine = {
    get: id => (id === rec.id ? rec : undefined),
    decideByChannel: async () => rec,
    putAdapterState: () => {},
    removeAdapterState: () => {},
    getAdapterState: () => undefined,
    listAdapterStates: () => [],
  }
  const sent: Array<{ text: string; keyboard: Array<Array<{ text: string }>>; parseMode?: string }> = []
  let htmlAttempts = 0
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      text?: string
      parse_mode?: string
      reply_markup?: { inline_keyboard: Array<Array<{ text: string }>> }
    }
    if (opts.failWhenTextHas && body.text?.includes(opts.failWhenTextHas)) {
      return new Response(JSON.stringify({ ok: false, description: "boom" }), { status: 400 })
    }
    if (body.parse_mode) {
      htmlAttempts++
      if (opts.rejectHtml) return new Response(JSON.stringify({ ok: false, description: "can't parse entities" }), { status: 400 })
    }
    if ((body.parse_mode ? htmlToPlain(body.text ?? "") : body.text ?? "").length > 4096) {
      return new Response(JSON.stringify({ ok: false, description: "message is too long" }), { status: 400 })
    }
    sent.push({ text: body.text ?? "", keyboard: body.reply_markup?.inline_keyboard ?? [], parseMode: body.parse_mode })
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
    ...(opts.pageUrl === undefined && !opts.pageDecides
      ? {}
      : { pageUrl: () => {
          const carried = opts.pageUrl === undefined ? { refusal: "" } : typeof opts.pageUrl === "string" ? { url: opts.pageUrl } : opts.pageUrl
          return opts.pageDecides ? { ...carried, decides: true } : carried
        } }),
  })
  return { bridge, sent, errors, htmlAttempts: () => htmlAttempts }
}

const labels = (kb: Array<Array<{ text: string }>>) => kb.flat().map(b => b.text)
const decisionButtons = (all: Array<{ keyboard: Array<Array<{ text: string }>> }>) =>
  all.flatMap(m => labels(m.keyboard)).filter(t => t === "Approve" || t === "Refuse")

describe("complete convention cards", () => {
  const preview = (count: number) => ({
    summary: "Review the sections",
    sections: Array.from({ length: count }, (_, i) => ({
      title: `Section ${i + 1}`,
      text: String.fromCharCode(97 + i).repeat(600),
    })),
  })

  it.each([undefined, "https://example.test/p/1"])("fits all five 600-character sections in one decision message (page %s)", async pageUrl => {
    const input = preview(5)
    const rec = record(input)
    const { bridge, sent } = setup(rec, { pageUrl })
    expect(await bridge.announce(rec.id)).toEqual({ posted: true })
    expect(sent).toHaveLength(1)
    expect(labels(sent[0]!.keyboard)).toEqual(["Approve", "Refuse"])
    expect(sent[0]!.text).toContain(input.summary)
    for (const { title, text } of input.sections) expect(sent[0]!.text).toContain(`<b>${title}</b>\n│ ${text}\n`)
    expect(sent[0]!.text).not.toContain("[cut here:")
  })

  it("offers only Voir when twenty more sections put the preview over the message limit", async () => {
    const rec = record(preview(25))
    const { bridge, sent } = setup(rec, { pageUrl: "https://example.test/p/1" })
    expect(await bridge.announce(rec.id)).toEqual({ posted: true })
    expect(sent).toHaveLength(1)
    expect(labels(sent[0]!.keyboard)).toEqual(["Voir"])
    expect(sent[0]!.text).toContain('20 more sections on the approval page ("Voir").')
  })

  it("shows link addresses and counts them toward the card limit", async () => {
    const label = "https://example.test/label"
    const url = "https://example.test/receipt"
    const short = record({ summary: `[${label}](${url})`, links: [{ label, url }] })
    const setupShort = setup(short)
    await setupShort.bridge.announce(short.id)
    expect(htmlToPlain(setupShort.sent[0]!.text).split(`${label} (${url})`)).toHaveLength(3)
    expect(decisionButtons(setupShort.sent)).toEqual(["Approve", "Refuse"])

    const links = Array.from({ length: 3 }, (_, i) => ({ label: `Receipt ${i}`, url: url + "a".repeat(1900 - url.length) }))
    const long = record({ links })
    const setupLong = setup(long, { pageUrl: "https://example.test/p/1" })
    await setupLong.bridge.announce(long.id)
    expect(labels(setupLong.sent[0]!.keyboard)).toEqual(["Voir"])
  })

  it("names files in mail previews and applies the file name limit", async () => {
    const rec = record({ kind: "mail", subject: "Hello", attachments: ["letter.pdf", { fileName: "copy.pdf", sizeBytes: 11 }] })
    const mail = setup(rec)
    await mail.bridge.announce(rec.id)
    expect(decisionButtons(mail.sent)).toEqual(["Approve", "Refuse"])
    expect(htmlToPlain(mail.sent[0]!.text)).toContain("Files: letter.pdf, copy.pdf (not sent here)")
    const long = record({ kind: "mail", attachments: [{ fileName: "a".repeat(121) + ".pdf" }] })
    const page = setup(long, { pageUrl: "https://example.test/p/1" })
    await page.bridge.announce(long.id)
    expect(labels(page.sent[0]!.keyboard)).toEqual(["Voir"])
  })

  it("renders the reminder preface", async () => {
    const rec = record({ summary: "Ready" })
    const { bridge, sent } = setup(rec)
    await bridge.announce(rec.id, { preface: "Reminder \u2800\u202e" })
    expect(htmlToPlain(sent[0]!.text)).toMatch(/^Reminder \\u2800\\u202e\n\n/)
  })

  it("delivers bounded plain parts after a formatting error", async () => {
    const rec = record({ summary: "Entire request" })
    const preface = "0123456789".repeat(450)
    const { bridge, sent } = setup(rec, { rejectHtml: true })
    await bridge.announce(rec.id, { preface })
    expect(sent.length).toBeGreaterThan(1)
    expect(sent.every(part => !part.parseMode && part.text.length <= 4096)).toBe(true)
    expect(sent.map(item => item.text).join("").startsWith(preface)).toBe(true)
    expect(decisionButtons(sent.slice(0, -1))).toEqual([])
    expect(labels(sent.at(-1)!.keyboard)).toEqual(["Approve", "Refuse"])
    expect(sent.at(-1)!.text).toContain("Entire request")
  })

  it("keeps text and buttons over the formatting entity limit", async () => {
    const summary = Array.from({ length: 110 }, (_, i) => `**${i}**`).join(" ")
    const rec = record({ summary })
    const { bridge, sent, htmlAttempts } = setup(rec)
    await bridge.announce(rec.id)
    expect(htmlAttempts()).toBe(0)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.text).toContain(summary)
    expect(decisionButtons(sent)).toEqual(["Approve", "Refuse"])
  })
})

describe("a page-required request with no page address", () => {
  it("webview: the whole request reaches the chat, no button, and it says where to answer", async () => {
    const rec = record({ presentation: "webview", summary: "Short", sections: [{ title: "Mail", text: "Hello from the invented request" }] })
    const { bridge, sent } = setup(rec)
    expect(await bridge.announce(rec.id)).toEqual({ posted: true, fallback: "approval-page-required" })
    const all = htmlToPlain(sent.map(m => m.text).join("\n"))
    // The defect this pins: the card announced the request and named no page, while the request itself never arrived.
    expect(all).toContain("Hello from the invented request")
    expect(decisionButtons(sent)).toEqual([])
    expect(sent.flatMap(m => labels(m.keyboard))).toEqual([])
    expect(all).toContain("shown here in full")
    expect(all).toContain("the window that asked for it")
    // Nothing tells the owner to configure a page that is not the answer any more.
    expect(all).not.toContain("approvals.uiBaseUrl")
  })

  it("names no page on a card whose request has none: it says where the answer is taken, and stops there", async () => {
    const rec = record({ presentation: "webview", summary: "Short" })
    const { bridge, sent } = setup(rec)
    await bridge.announce(rec.id)
    const all = htmlToPlain(sent.map(m => m.text).join("\n"))
    expect(all).toContain("the window that asked for it, on this machine")
    // The line used to open by telling its reader to answer "where it was opened", which reads as the page: this card has none.
    expect(all).not.toContain("Answer it where it was opened")
    expect(all).not.toContain("approvals.uiBaseUrl")
  })

  it("a refused page address: the act goes out in full too, with the reason and no button", async () => {
    const rec = record({
      presentation: "webview",
      summary: "Starting a program",
      sections: [{ title: "Program", text: "invented-program --serve --port 0" }],
    })
    const { bridge, sent } = setup(rec, { pageUrl: { refusal: "the page of that app cannot show this request" } })
    expect(await bridge.announce(rec.id)).toEqual({ posted: true })
    const all = htmlToPlain(sent.map(m => m.text).join("\n"))
    expect(all).toContain("invented-program --serve --port 0")
    expect(all).toContain("the page of that app cannot show this request")
    expect(all).toContain("shown here in full")
    expect(decisionButtons(sent)).toEqual([])
  })

  it("files the chat does not receive: the full text as well, no decision button", async () => {
    const rec = record({ summary: "Short", attachments: ["/tmp/invented-a.pdf"] })
    const { bridge, sent } = setup(rec)
    const result = await bridge.announce(rec.id)
    expect(result).toEqual({ posted: true, fallback: "approval-page-required" })
    expect(decisionButtons(sent)).toEqual([])
    expect(htmlToPlain(sent.map(m => m.text).join("\n"))).toContain("shown here in full")
  })

  it("cut on the way, answered elsewhere: no page to configure, and it says so", async () => {
    const long = "y".repeat(1_500)
    const rec = record({
      presentation: "webview",
      summary: "Starting a program",
      sections: [
        { title: "One", text: long },
        { title: "Two", text: `${long} BOOM` },
        { title: "Three", text: long },
      ],
    })
    // A middle body message the chat refuses: the request did not reach the reader whole. Only where the page answers does the
    // card say so; the setting is on here, which is the case this line was written for.
    const { bridge, sent } = setup(rec, { failWhenTextHas: "BOOM", pageDecides: true })
    const result = await bridge.announce(rec.id)
    const all = htmlToPlain(sent.map(m => m.text).join("\n"))
    // The instruction to configure a page is exactly what this path must not carry: the request is answered where it was opened.
    expect(all).not.toContain("approvals.uiBaseUrl")
    expect(all).toContain("cut or could not be sent")
    expect(all).toContain("the window that asked for it")
    expect(decisionButtons(sent)).toEqual([])
    expect(sent.flatMap(m => labels(m.keyboard))).toEqual([])
    expect(result).toEqual({ posted: true, fallback: "approval-page-required" })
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
    expect(sent[sent.length - 1]!.text).toContain("Cannot be decided from Telegram")
  })

  it("a request too big for the message cap: no decision button", async () => {
    const rec = record(longPreview("HUGE", 80000))
    const { bridge, sent } = setup(rec)
    await bridge.announce(rec.id)
    expect(decisionButtons(sent)).toEqual([])
    expect(sent[sent.length - 1]!.text).toContain("Cannot be decided from Telegram")
  })

  it("offers only the page when the compact card cannot fit the whole preview", async () => {
    const rec = record(longPreview("REVIEW", 6000))
    const { bridge, sent } = setup(rec, { pageUrl: "https://example.test/p/1" })
    await bridge.announce(rec.id)
    expect(sent).toHaveLength(1)
    expect(labels(sent[0]!.keyboard)).toEqual(["Voir"])
    expect(sent[0]!.text).toContain("[cut here:")
  })

  it("keeps decision buttons when unexpected fields all fit on the card", async () => {
    const rec = record({ sections: [{ title: "Order", body: "Ready", text: "Confirm", amount: 25 }], note: null })
    const { bridge, sent } = setup(rec)
    expect(await bridge.announce(rec.id)).toEqual({ posted: true })
    expect(sent).toHaveLength(1)
    expect(decisionButtons(sent)).toEqual(["Approve", "Refuse"])
    expect(sent[0]!.text).toContain("Ready\n│ text: Confirm\n│ amount: 25")
    expect(sent[0]!.text).toContain("note: null")
  })

  it("does not mistake preview text for the renderer's cut signal", async () => {
    const rec = record({ summary: "Ready", note: "[cut here: an example]" })
    const { bridge, sent } = setup(rec)
    expect(await bridge.announce(rec.id)).toEqual({ posted: true })
    expect(decisionButtons(sent)).toEqual(["Approve", "Refuse"])
  })

  it("offers only the page when a value cannot be shown, or no decision without a page", async () => {
    const beyondLimit = Array.from({ length: 70 }).reduce<unknown>(value => ({ child: value }), "end")
    const rec = record({ summary: "Ready", data: beyondLimit })
    const page = setup(rec, { pageUrl: "https://example.test/p/1" })
    await page.bridge.announce(rec.id)
    expect(labels(page.sent[0]!.keyboard)).toEqual(["Voir"])
    const chat = setup(rec)
    await chat.bridge.announce(rec.id)
    expect(decisionButtons(chat.sent)).toEqual([])
    expect(chat.sent.at(-1)!.text).toContain("Cannot be decided from Telegram")
  })
})

it("shows the policy refusal with the native decision buttons when the card can be reviewed in chat", async () => {
  const rec = record({ summary: "Short" })
  const { bridge, sent } = setup(rec, { pageUrl: { refusal: "Open it in the paired browser." } })
  expect(await bridge.announce(rec.id)).toEqual({ posted: true })
  expect(decisionButtons(sent)).toEqual(["Approve", "Refuse"])
  expect(sent[0]!.text).toContain("Open it in the paired browser.")
  expect(labels(sent[0]!.keyboard)).not.toContain("Voir")
})

it("gives the paired-browser instruction for page-only cards", async () => {
  const rec = record({ presentation: "webview", summary: "Short" })
  const { bridge, sent } = setup(rec, { pageUrl: { refusal: "Open it in the paired browser." } })
  expect(await bridge.announce(rec.id)).toEqual({ posted: true })
  expect(sent[0]!.text).toContain("Open it in the paired browser.")
  expect(sent[0]!.text).not.toContain("approvals.uiBaseUrl")
  expect(decisionButtons(sent)).toEqual([])
})

it.each([
  ["long title", { summary: "Short" }, "x".repeat(301)],
  ["total cap", { summary: "word ".repeat(16000) }, "Review"],
] as const)("withholds a native decision for an incomplete request (%s)", async (_case, preview, title) => {
  const rec = { ...record(preview), title }
  const { bridge, sent } = setup(rec, { pageUrl: { refusal: "Open it in the paired browser." } })
  await bridge.announce(rec.id)
  expect(decisionButtons(sent)).toEqual([])
  expect(sent.at(-1)?.text).toContain("Part of this request was cut or could not be sent")
  expect(sent.some(card => card.text.includes("approvals.uiBaseUrl"))).toBe(false)
})

it("answers a whole request without a page where it was asked, the setting off as well as on", async () => {
  const rec = { ...record({ presentation: "webview", summary: "Short" }), title: "Review" }
  // The setting off: the line names the window that asked for the answer, which is true whatever the page can do, so it is the
  // same sentence as before and it does not depend on `pageDecides`.
  const off = setup(rec)
  await off.bridge.announce(rec.id)
  expect(off.sent.at(-1)!.text).toContain("This request is shown here in full")
  expect(decisionButtons(off.sent)).toEqual([])
  // The setting on, the same card says exactly the same thing.
  const on = setup(rec, { pageDecides: true })
  await on.bridge.announce(rec.id)
  expect(on.sent.at(-1)!.text).toBe(off.sent.at(-1)!.text)
})

it("says where to answer a cut request only where the page can answer, and never claims it was shown in full", async () => {
  const cut = { ...record({ presentation: "webview", summary: "Short" }), title: "x".repeat(301) }
  const on = setup(cut, { pageDecides: true })
  await on.bridge.announce(cut.id)
  expect(on.sent.at(-1)!.text).toContain("Part of this request could not be shown here")
  // A card that lost a fragment never claims the request was shown here in full, even with the page answering.
  expect(on.sent.at(-1)!.text).not.toContain("shown here in full")
  // With the setting off there is no page that answers: the card keeps the line it always carried, and says the page is missing.
  const off = setup(cut)
  expect(await off.bridge.announce(cut.id)).toEqual({ posted: true, fallback: "approval-page-required" })
  expect(off.sent.at(-1)!.text).toContain("approvals.uiBaseUrl")
  expect(off.sent.at(-1)!.text).not.toContain("Answer it where it was opened")
  // A request that did reach the chat whole keeps the sentence that says so.
  const whole = { ...record({ presentation: "webview", summary: "Short" }), title: "Review" }
  const full = setup(whole, { pageDecides: true })
  await full.bridge.announce(whole.id)
  expect(full.sent.at(-1)!.text).toContain("This request is shown here in full")
})

it.each([
  ["section without a title", { sections: [{ text: "Details" }] }, "Details"],
  ["link without HTTPS", { links: [{ url: "http://example.test/" }] }, "http://example.test/"],
] as const)("keeps the native decision under a policy refusal when the chat shows the whole request (%s)", async (_case, preview, shown) => {
  const rec = record(preview)
  const { bridge, sent } = setup(rec, { pageUrl: { refusal: "Open it in the paired browser." } })
  await bridge.announce(rec.id)
  expect(sent.some(card => card.text.includes(shown))).toBe(true)
  expect(decisionButtons(sent)).toEqual(["Approve", "Refuse"])
})
