/**
 * Telegram card text: pure functions, no bridge or runtime needed.
 * The bridge end-to-end tests live in the runtime package's suite
 * (`reach-telegram-approval-bridge.test.ts`), which depends on this package,
 * so neither package type-checks the other's source by relative path.
 */

import { describe, expect, it } from "vitest"

import {
  describeApproval,
  describeApprovalFull,
  describeApprovalMessages,
  humanExpiry,
  htmlToPlain,
  promisesApprovalPage,
  splitCardMessages,
} from "../approval-card-text.js"

function plain(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
}

describe("splitCardMessages", () => {
  it("splits a fenced line of pure whitespace without hanging, and keeps every character", async () => {
    const pieces = splitCardMessages(`<pre>${" ".repeat(4000)}x</pre>`)
    expect(pieces.length).toBeGreaterThan(1)
    expect(htmlToPlain(pieces.join(""))).toContain("x")
    for (const piece of pieces) {
      expect((piece.match(/<pre>/g) ?? []).length).toBe((piece.match(/<\/pre>/g) ?? []).length)
    }
  })
})

describe("describeApprovalFull", () => {
  it("the full-text fallback renders body sections and never the presentation", async () => {
    const text = plain(
      describeApprovalFull({
        id: "apr_x", title: "t", kind: "k", channels: ["telegram"], status: "pending",
        preview: { summary: "S", presentation: "webview", sections: [{ title: "T", body: "B1", text: "ignored" }] },
      } as never),
    )
    expect(text).toContain("T\nB1")
    expect(text).not.toContain("ignored")
    expect(text).not.toContain("presentation")
  })
})

describe("who asked, on the card", () => {
  it("a page of an app holding a device key is named as such, never as the operator", () => {
    const text = plain(describeApproval({
      id: "apr_d", title: "t", kind: "app_device_grant", channels: ["web_click"], status: "pending", preview: { summary: "S" },
      requestedBy: { appDevice: { appId: "@acme/notes", deviceId: "ab".repeat(32) } },
    } as never))
    expect(text).toContain("Requested by a page of the app @acme/notes (key abababababab), not by the operator")
    expect(text).not.toContain("Requested by the operator")
  })
})

describe("a free-form preview, same shape as a real dunning request (invented data)", () => {
  const record = {
    id: "apr_freeform",
    title: "Review the outbound campaign",
    kind: "send",
    channels: ["telegram"],
    status: "pending",
    requestedBy: { sessionId: "sess_invented_123" },
    expiresAt: "2026-12-30T17:40:00Z",
    preview: {
      category: "publication",
      resume: "A short invented summary of the campaign.",
      messages: [
        {
          agency: "Northwind Studio",
          email: "hello@northwind.example",
          subject: "Spring catalogue",
          body: "Hello,\\n\\nWe have a new catalogue for you.\\nIt ships next week.",
          capture: "shot.png",
        },
      ],
      note: "Invented note for the renderer.",
    },
  }

  it("renders readable blocks, real line breaks, labels and no JSON, session id or ISO expiry", () => {
    const previousTz = process.env.TZ
    process.env.TZ = "Europe/Paris"
    try {
      const html = describeApproval(record as never)
      const text = plain(html)
      expect(text).toContain("A short invented summary of the campaign.")
      expect(text).toContain("category: publication")
      expect(html).toContain("<b>Northwind Studio</b>")
      expect(text).toContain("email: hello@northwind.example")
      expect(text).toContain("subject: Spring catalogue")
      expect(text).toContain("body:\nHello,\n\nWe have a new catalogue for you.\nIt ships next week.")
      expect(text).toContain("note: Invented note for the renderer.")
      expect(text).not.toContain("\\n")
      expect(text).not.toMatch(/[{}[\]]|"agency"|"email"/)
      expect(text).not.toContain("sess_invented_123")
      expect(text).toContain("Requested by: an agent session")
      expect(text).not.toContain("2026-12-30T17:40:00Z")
      expect(text).toContain("Expires: 30 Dec 2026, 18:40 CET")
      expect(text).toContain("shot.png")
    } finally {
      if (previousTz === undefined) delete process.env.TZ
      else process.env.TZ = previousTz
    }
  })

  it("the full-text fallback renders the same blocks, readable and whole", () => {
    const text = plain(describeApprovalFull(record as never))
    expect(text).toContain("Northwind Studio\nemail: hello@northwind.example")
    expect(text).toContain("body:\nHello,\n\nWe have a new catalogue for you.")
    expect(text).not.toContain("\\n")
    expect(text).not.toMatch(/[{}[\]]|"agency"/)
  })

  it("when too long, the card is short (title, summary, item titles) and points at the page", () => {
    const long = {
      ...record,
      preview: {
        ...record.preview,
        messages: Array.from({ length: 8 }, (_, i) => ({
          agency: `Invented Studio ${i + 1}`,
          email: `hello${i + 1}@example.invalid`,
          subject: `Subject ${i + 1}`,
          body: "A long invented paragraph. ".repeat(80),
        })),
      },
    }
    const html = describeApproval(long as never)
    const text = plain(html)
    expect(text.length).toBeLessThanOrEqual(1800)
    expect(promisesApprovalPage(html)).toBe(true)
    expect(text).toContain("A short invented summary of the campaign.")
    expect(text).toContain("Invented Studio 1")
    expect(text).toContain("Invented Studio 8")
    expect(text).not.toContain("hello1@example.invalid")
    expect(text).not.toContain("A long invented paragraph.")
    expect(text).toMatch(/\[cut here: \d+ more characters\./)
    expect(htmlToPlain(html)).not.toContain("\\n")
  })

  it("with no page configured, the fallback sends the whole readable request in messages", () => {
    const { messages, hidden } = describeApprovalMessages(record as never)
    expect(hidden).toBe(0)
    const joined = plain(messages.join("\n"))
    expect(joined).toContain("Northwind Studio")
    expect(joined).toContain("We have a new catalogue for you.")
    expect(joined).not.toContain("\\n")
  })

  it("renders Markdown inside a free-form value instead of showing raw markup", () => {
    const markdown = {
      ...record,
      preview: { note: "**bold** and `code`, see [offer](https://example.test/o)" },
    }
    const html = describeApproval(markdown as never)
    expect(html).toContain("<b>bold</b>")
    expect(html).toContain("<code>code</code>")
    expect(html).toContain('<a href="https://example.test/o">offer</a>')
    expect(plain(html)).not.toContain("**bold**")
  })

  it("counts exactly the characters left out when the compact card drops whole items", () => {
    const items = Array.from({ length: 200 }, (_, i) => ({
      agency: `Studio ${String(i).padStart(3, "0")}`,
      body: "x".repeat(500),
    }))
    const long = { ...record, preview: { messages: items } }
    const text = plain(describeApproval(long as never))
    const shown = (text.match(/^Studio \d{3}$/gm) ?? []).length
    expect(shown).toBeGreaterThan(0)
    expect(shown).toBeLessThan(items.length)
    const fieldsPerItem = "body".length + 2 + 500
    const expected = items.length * fieldsPerItem + (items.length - shown) * "Studio 000".length
    expect(text).toContain(`[cut here: ${expected} more characters.`)
  })

  it("a long single field travels whole in the fallback, every occurrence kept", () => {
    const long = { ...record, preview: { description: "long text ".repeat(600) } }
    const { messages, hidden } = describeApprovalMessages(long as never)
    expect(hidden).toBe(0)
    expect(messages.length).toBeGreaterThan(1)
    const joined = plain(messages.join("\n"))
    expect(joined.split("long text").length - 1).toBe(600)
    expect(joined).not.toContain("sess_invented_123")
  })
})

describe("humanExpiry", () => {
  it("writes an ISO timestamp in the host time zone with its abbreviation, and keeps an unparseable one as written", () => {
    const previousTz = process.env.TZ
    process.env.TZ = "Europe/Paris"
    try {
      expect(humanExpiry("2026-12-30T17:40:00Z")).toBe("30 Dec 2026, 18:40 CET")
      expect(humanExpiry("2026-07-30T17:40:00Z")).toBe("30 Jul 2026, 19:40 CEST")
      expect(humanExpiry("not a date")).toBe("not a date")
    } finally {
      if (previousTz === undefined) delete process.env.TZ
      else process.env.TZ = previousTz
    }
  })
})

describe("a device-grant request, as the daemon writes it", () => {
  const record = {
    id: "apd_card", title: "Let one browser act for the app @acme/notes", kind: "app_device_grant", channels: ["telegram"], status: "pending",
    preview: {
      summary: "A page of the app @acme/notes asks that one browser may act for this app for 12 hours. Key fingerprint: abababababab.",
      sections: [
        { title: "App", text: "@acme/notes" },
        { title: "Key fingerprint", text: "abababababab" },
        { title: "Duration", text: "12 hours" },
        { title: "Name given by the page (not verified)", text: "My laptop" },
      ],
    },
    requestedBy: { appDevice: { appId: "@acme/notes", deviceId: "ab".repeat(32) } },
  }

  it.each([["the card", describeApproval], ["the full text", describeApprovalFull]] as const)("%s shows each part in words, the label as not verified, and no raw JSON", (_n, describe_) => {
    const text = plain(describe_(record as never))
    for (const part of ["@acme/notes", "abababababab", "12 hours", "Name given by the page (not verified)", "My laptop"]) expect(text).toContain(part)
    expect(text).not.toMatch(/[{}]|"text"|"title"|"verified"/)
  })
})
