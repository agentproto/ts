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
  textToHtml,
} from "../approval-card-text.js"

function plain(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/^│ /gm, "")
}

describe("textToHtml", () => {
  it("keeps literal text on both fence lines and blank lines inside the block", () => {
    const text = ["``` opening <note>", "first", "", "", "last", "``` closing & note"].join("\n")
    expect(textToHtml(text)).toBe("<pre>``` opening &lt;note&gt;\nfirst\n\n\nlast\n``` closing &amp; note</pre>")
  })

  it("preserves a shorter fence inside a fenced block", () => {
    expect(textToHtml("````\n``` literal\n````")).toBe("<pre>````\n``` literal\n````</pre>")
  })

  it("keeps literal line and inline markers in plain text", () => {
    const text = "# Sample\n> text\n---\n| a | b |\n**bold** and `code`"
    const html = textToHtml(text)
    expect(html).toContain("<b>**bold**</b> and <code>`code`</code>")
    expect(htmlToPlain(html)).toBe(text)
  })

  it("renders long lines of repeated characters", () => {
    const input = `${" ".repeat(40_000)}sample\n${"[".repeat(40_000)}`
    const start = performance.now()
    expect(textToHtml(input)).toBe(input)
    expect(performance.now() - start).toBeLessThan(400)
  })
})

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
  it("the full-text fallback renders both distinct texts and consumes the presentation preference", async () => {
    const text = plain(
      describeApprovalFull({
        id: "apr_x", title: "t", kind: "k", channels: ["telegram"], status: "pending",
        preview: { summary: "S", presentation: "webview", sections: [{ title: "T", body: "B1", text: "B2" }] },
      } as never),
    )
    expect(text).toContain("T\nB1\ntext: B2")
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
          body: "Hello,\n\nWe have a new catalogue for you.\nIt ships next week.",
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
      expect(html).toContain("<b>agency: Northwind Studio</b>")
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

  it("shows free-form values as literal text", () => {
    const markdown = {
      ...record,
      preview: { note: "**bold** and `code`, see [offer](https://example.test/o)" },
    }
    const html = describeApproval(markdown as never)
    expect(plain(html)).toContain("note: **bold** and `code`, see [offer](https://example.test/o)")
    expect(html).not.toContain("<a href=")
  })

  it("counts exactly the characters left out when the compact card drops whole items", () => {
    const items = Array.from({ length: 200 }, (_, i) => ({
      agency: `Studio ${String(i).padStart(3, "0")}`,
      body: "x".repeat(500),
    }))
    const long = { ...record, preview: { messages: items } }
    const text = plain(describeApproval(long as never))
    const shown = (text.match(/^agency: Studio \d{3}$/gm) ?? []).length
    expect(shown).toBeGreaterThan(0)
    expect(shown).toBeLessThan(items.length)
    const fieldsPerItem = "body".length + 2 + 500
    const expected = items.length * fieldsPerItem + (items.length - shown) * "agency: Studio 000".length
    expect(text).toContain(`[cut here: ${expected} more characters.`)
  })

  it("a long single field travels whole in the fallback, every occurrence kept", () => {
    const long = { ...record, preview: { description: "long text ".repeat(600) } }
    const { messages, hidden } = describeApprovalMessages(long as never)
    expect(hidden).toBe(0)
    expect(messages.length).toBeGreaterThan(1)
    const joined = messages.map(plain).join("")
    expect(joined).toContain("long text ".repeat(600))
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

  it("keeps preview text within the quoted part of the card", () => {
    const html = `<b>Approval needed: Let one browser act for the app @acme/notes</b>
Kind: app_device_grant

│ A page of the app @acme/notes asks that one browser may act for this app for 12 hours. Key fingerprint: abababababab.

│ <b>App</b>
│ @acme/notes

│ <b>Key fingerprint</b>
│ abababababab

│ <b>Duration</b>
│ 12 hours

│ <b>Name given by the page (not verified)</b>
│ My laptop

Requested by a page of the app @acme/notes (key abababababab), not by the operator: refuse if you did not ask for it`
    expect(describeApproval(record as never)).toBe(html)
  })
})

describe("every field of the preview", () => {
  const record = (preview: unknown) => ({ title: "Review the order", kind: "send", preview } as never)
  const renders = { card: describeApproval, full: describeApprovalFull }

  it.each(Object.entries(renders))("%s keeps malformed sections, both texts and additional fields in order", (_surface, render) => {
    const html = render(record({
      sections: [
        { title: "Order", body: "Ready", text: "Confirm the order", amount: 25, details: { delivery: null } },
        { title: false, note: "**literal**" },
        null,
        { title: "No body", settled: false },
      ],
      extra: null,
    }))
    const text = plain(html)
    expect(text).toMatch(/Order\nReady\ntext: Confirm the order\namount: 25\ndetails: delivery: null[\s\S]*title: false\nnote: \*\*literal\*\*[\s\S]*Section\nnull[\s\S]*No body\nsettled: false[\s\S]*extra: null/)
  })

  it.each(Object.entries(renders))("%s shows all link fields and writes unusable links literally", (_surface, render) => {
    const html = render(record({
      links: [
        { label: "Receipt", url: "https://example.test/receipt", amount: 25 },
        { label: 17, url: "https://example.test/order", amount: null },
        { label: "Copy", url: "http://example.test/copy" },
        null,
      ],
    }))
    expect(html).toContain('<a href="https://example.test/receipt">Receipt</a> (https://example.test/receipt)\n│ amount: 25')
    expect(plain(html)).toContain("label: 17\nurl: https://example.test/order\namount: null\nlabel: Copy\nurl: http://example.test/copy\nnull")
    expect(html.match(/<a href=/g)).toHaveLength(1)
  })

  it.each(Object.entries(renders))("%s keeps list keys, nested nulls and control or direction marks", (_surface, render) => {
    const html = render(record({ entries: [{ "ordered\u202e": "Item\u0000", "<label>\n": null, nested: { presentation: "note", tags: [null, 7] } }] }))
    const text = plain(html)
    expect(text).toContain("ordered\\u202e: Item\\u0000")
    expect(text).toContain("<label>\\u000a: null")
    expect(text).toContain("presentation: note")
    expect(text).toMatch(/tags:\s*- null\s*- 7/)
    expect(html).toContain("&lt;label&gt;")
    expect(html).not.toMatch(/[\u202e\u0000]/)
    expect(plain(render(record(null)))).toContain("null")
  })

  it("shows carriage returns in section bodies and other values", () => {
    const input = record({ sections: [{ title: "Order", body: "First\rSecond" }], note: "A\rB" })
    for (const render of Object.values(renders)) {
      const text = plain(render(input))
      expect(text).toContain("First\\u000dSecond")
      expect(text).toContain("note: A\\u000dB")
    }
    expect(textToHtml("First\rSecond")).toBe("First\\u000dSecond")
    expect(textToHtml("First\r\nSecond\r\r\nThird")).toBe("First\nSecond\\u000d\nThird")
  })

  it("shows the text field when it matches the section body", () => {
    const input = record({ sections: [{ title: "Order", body: "Ready", text: "Ready" }] })
    for (const render of Object.values(renders)) {
      expect(plain(render(input))).toContain("Ready\ntext: Ready")
    }
  })

  it("shows the transfer status of each unnamed mail attachment", () => {
    const input = record({ kind: "mail", attachments: [{ pages: 2 }, { pages: 3 }] })
    for (const render of Object.values(renders)) {
      const text = plain(render(input))
      expect(text).toContain("Attachment 1 (unnamed): not sent here")
      expect(text).toContain("Attachment 2 (unnamed): not sent here")
      expect(text).toContain("pages: 2")
      expect(text).toContain("pages: 3")
    }
  })

  it("keeps a long token and escaped characters in fallback messages", () => {
    const token = "<field>&".repeat(900)
    const preview = { links: [{ label: "Long link", url: `https://example.test/${token}` }] }
    const { messages, hidden, incomplete } = describeApprovalMessages(record(preview))
    expect(hidden).toBe(0)
    expect(incomplete).toBeUndefined()
    expect(messages.length).toBeGreaterThan(1)
    expect(messages.map(plain).join("")).toContain(`https://example.test/${token}`)
    expect(messages.every(message => !message.includes("<field>") && htmlToPlain(message).length <= 3800)).toBe(true)
  })

  it("uses the last allowed message for content when the full preview fits exactly", () => {
    const preview = { sections: [{ title: "Order", text: "word ".repeat(1200) }] }
    const full = describeApprovalMessages(record(preview))
    const needed = full.messages.length
    expect(needed).toBeGreaterThan(1)
    expect(describeApprovalMessages(record(preview), [], undefined, needed)).toEqual(full)
    expect(describeApprovalMessages(record(preview), [], undefined, needed - 1)).toMatchObject({ incomplete: true })
  })

  it("retains attachment fields beside the file transfer status", () => {
    const html = describeApproval(record({ attachments: [{ name: "order.pdf", note: null, pages: 2 }] }), [
      { name: "order.pdf", sent: { size: "1 KB" } },
    ])
    expect(plain(html)).toContain("name: order.pdf\n    note: null\n    pages: 2")
    expect(plain(html)).toContain("order.pdf (1 KB), sent above")
  })

  it("signals loss for content that has no text representation", () => {
    const preview = { summary: "Ready", other: Symbol("unavailable") }
    const losses: boolean[] = []
    const input = record(preview)
    expect(promisesApprovalPage(describeApproval(input, [], undefined, () => { losses.push(true) }))).toBe(true)
    expect(losses).toEqual([true])
    expect(describeApprovalMessages(input)).toMatchObject({ hidden: 0, incomplete: true })
  })
})
