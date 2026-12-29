/**
 * The approval card page is what a human reads in "card" mode: a rich
 * preview renders through the one reach convention (summary, sections,
 * links, attachments), parsed once on the daemon side by
 * `approval_card_list` (`@agentproto/reach`'s parser, the same one the
 * other surfaces use). The page renders that model and parses nothing of
 * its own; everything that comes from an approval is written with
 * `textContent`, never `innerHTML`. The page renders client-side, so these
 * tests run its script against a fake DOM fed by the real
 * `approval_card_list` tool.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createSessionEventBus } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL } from "../approvals/registry.js"
import { humanizeApprovalError, renderApprovalCardHtml } from "../approvals/card.js"
import { connectCards, type FakeNode, runCardPage } from "./helpers/approvals-card-page.js"

let home: string
let engine: ApprovalsEngine
let closeCards: (() => Promise<void>) | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-card-render-"))
  engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL] })
})

afterEach(async () => {
  await closeCards?.()
  closeCards = undefined
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
})

/** Creates the approval, runs its card page, and returns the rendered card. */
async function render(preview: unknown, title = "Send this email") {
  const id = engine.request({ kind: "send", title, preview, payload: { x: 1 } }, { sessionId: "sess_abc" }).id
  const host = await connectCards(engine)
  closeCards = host.close
  const page = runCardPage(renderApprovalCardHtml(id), { callTool: host.callTool })
  await page.flush()
  const card = page.cards()[0]!
  const one = (cls: string): FakeNode | undefined => card.findAll(n => n.className === cls)[0]
  return { page, card, id, one, text: card.textContent }
}

describe("readable approval card", () => {
  it("renders a rich preview through the reach convention: summary, sections, links, attachments", async () => {
    const { one, card } = await render({
      summary: "Pay the October invoice",
      sections: [
        { title: "Amount", text: "12 EUR, due today" },
        { title: "Detail", text: "Line one\nLine two" },
      ],
      links: [{ label: "Invoice", url: "https://example.com/invoice" }],
      attachments: ["invoice.pdf", { name: "receipt.pdf" }],
    })
    expect(one("summary")!.textContent).toBe("Pay the October invoice")
    expect(card.findAll(n => n.tag === "h4").map(n => n.textContent)).toEqual(["Amount", "Detail"])
    expect(card.findAll(n => n.className === "body").map(n => n.textContent)).toEqual([
      "12 EUR, due today",
      "Line one\nLine two",
    ])
    const anchors = card.findAll(n => n.tag === "a")
    expect(anchors.map(a => a.textContent)).toEqual(["Invoice"])
    expect(anchors[0]!.getAttribute("href")).toBe("https://example.com/invoice")
    expect(one("attachments")!.findAll(n => n.tag === "li").map(n => n.textContent)).toEqual([
      "invoice.pdf",
      "receipt.pdf",
    ])
    expect(card.textContent).not.toContain("{")
  })

  it("a link without a label shows its url", async () => {
    const { card } = await render({ summary: "s", links: [{ label: "", url: "https://example.com/plain" }] })
    const anchors = card.findAll(n => n.tag === "a")
    expect(anchors.map(a => [a.textContent, a.getAttribute("href")])).toEqual([
      ["https://example.com/plain", "https://example.com/plain"],
    ])
  })

  it("a minimal preview renders its summary and nothing else", async () => {
    const { one, card } = await render({ summary: "Approve the payment" })
    expect(one("summary")!.textContent).toBe("Approve the payment")
    expect(card.findAll(n => n.tag === "h4")).toHaveLength(0)
    expect(card.findAll(n => n.tag === "a")).toHaveLength(0)
    expect(card.findAll(n => n.className === "attachments")).toHaveLength(0)
  })

  it("a preview without a summary leaves the title alone on the card", async () => {
    const { page, card } = await render({}, "Just a title")
    expect(page.titleOf(card)).toBe("Just a title")
    expect(card.findAll(n => n.className === "summary")).toHaveLength(0)
    expect(card.findAll(n => n.tag === "h4")).toHaveLength(0)
  })

  it("keeps only what the one parser keeps: a section without a title, an http link and a path attachment are dropped", async () => {
    const { one, card } = await render({
      summary: "Mixed",
      sections: [{ title: "Good", text: "kept" }, { text: "no title" }],
      links: [
        { label: "Safe", url: "https://example.com/safe" },
        { label: "Unsafe", url: "http://example.com/unsafe" },
      ],
      attachments: ["ok.pdf", { name: "../escape.pdf" }, 42],
    })
    expect(card.findAll(n => n.tag === "h4").map(n => n.textContent)).toEqual(["Good"])
    expect(card.findAll(n => n.tag === "a").map(a => a.textContent)).toEqual(["Safe"])
    expect(one("attachments")!.findAll(n => n.tag === "li").map(n => n.textContent)).toEqual(["ok.pdf"])
    expect(card.textContent).not.toContain("Unsafe")
    expect(card.textContent).not.toContain("escape")
  })

  it("a non-object preview is tolerated like on every other surface: the card stays readable, no dump", async () => {
    const { page, card } = await render("just a string, not an object")
    expect(page.titleOf(card)).toBe("Send this email")
    expect(card.textContent).not.toContain("just a string")
    expect(card.textContent).not.toContain("{")
  })

  it("a legacy preview shape is left to the approval page: the card keeps the convention fields only", async () => {
    const { card } = await render({
      kind: "mail",
      to: ["ana@example.com"],
      cc: [],
      subject: "Invoice for October",
      body: "Please pay.",
    })
    expect(card.textContent).not.toContain("ana@example.com")
    expect(card.textContent).not.toContain("Invoice for October")
    expect(card.textContent).not.toContain("Please pay")
    expect(card.textContent).not.toContain("{")
  })

  it("writes an injection attempt in the summary, a section title and the card title as plain text, never as nodes", async () => {
    const attack = `<img src=x onerror=alert(1)><script>alert(2)</script>`
    const { page, card, one } = await render(
      { summary: attack, sections: [{ title: attack, text: attack }] },
      attack,
    )
    expect(page.titleOf(card)).toBe(attack)
    expect(one("summary")!.textContent).toBe(attack)
    expect(card.findAll(n => n.tag === "h4")[0]!.textContent).toBe(attack)
    const tags = new Set(card.findAll(() => true).map(n => n.tag))
    expect(tags.has("img")).toBe(false)
    expect(tags.has("script")).toBe(false)
  })

  it("caps the sections, links and attachments it renders, and says how many are left out", async () => {
    const { one, card } = await render({
      summary: "s",
      sections: Array.from({ length: 25 }, (_, i) => ({ title: `t${i}`, text: "x" })),
      links: Array.from({ length: 25 }, (_, i) => ({ label: "l", url: `https://example.com/l${i}` })),
      attachments: Array.from({ length: 25 }, (_, i) => `f-${i}.pdf`),
    })
    expect(card.findAll(n => n.tag === "h4")).toHaveLength(20)
    expect(card.findAll(n => n.tag === "a")).toHaveLength(20)
    expect(one("attachments")!.findAll(n => n.tag === "li")).toHaveLength(20)
    expect(one("more")!.textContent).toBe("+5 more sections, 5 more links, 5 more attachments")
  })

  it("a script-breaking approval id cannot close the inline script", () => {
    const html = renderApprovalCardHtml("</script><b>x")
    expect(html.match(/<\/script>/g)).toHaveLength(1)
    expect(html).toContain("\\u003c/script>")
  })

  it("has no ticket or approval text in the HTML, and never uses innerHTML", () => {
    const html = renderApprovalCardHtml("apr_1")
    expect(html).not.toContain("innerHTML")
    expect(html).not.toContain("var TICKET")
  })
})

describe("humanizeApprovalError", () => {
  const FORBIDDEN = /ticket|agentproto|daemon|session|mcp|_|:|—/i

  it.each([
    ["ticket_invalid: expired", "This card was refreshed. Click again to decide."],
    ["ticket_invalid: used", "This card was refreshed. Click again to decide."],
    ["ticket_invalid: mismatch", "This card was refreshed. Click again to decide."],
    ['approval is "approved", not pending', "This request is no longer waiting for a decision."],
    ["approval apr_123 is pending", "This request is no longer waiting for a decision."],
    ["approval apr_123 is denied", "This request is no longer waiting for a decision."],
    ["approval apr_123 is cancelled", "This request is no longer waiting for a decision."],
    ["no approval apr_123", "This request is no longer waiting for a decision."],
    ["Approval apr_123 was not found.", "This request is no longer waiting for a decision."],
    ["boom: ECONNRESET", "Something went wrong. Try again."],
    ["", "Something went wrong. Try again."],
  ])("maps %j", (raw, expected) => {
    const out = humanizeApprovalError(new Error(raw))
    expect(out).toBe(expected)
    expect(out).not.toMatch(FORBIDDEN)
  })

  it("never echoes an unknown value", () => {
    expect(humanizeApprovalError({ code: "secret_code" })).toBe("Something went wrong. Try again.")
  })
})
