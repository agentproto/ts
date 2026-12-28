import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ApprovalCard, ApprovalPage, DEFAULT_LABELS, readApproval, type Labels } from "../index.js"
import { CATEGORIES, CONTROLS, REASONS, STATES, item } from "./fixtures.js"

afterEach(cleanup)

const facts = () => document.querySelector('[data-slot="facts"]') as HTMLElement

describe("every value the daemon can send is shown in words", () => {
  it.each(CATEGORIES)("category %s", category => {
    render(<ApprovalCard approval={item({ category })} />)
    const expected = DEFAULT_LABELS[`category.${category}` as keyof typeof DEFAULT_LABELS]
    expect(document.querySelector('[data-kind="type"]')?.textContent).toContain(expected)
    expect(document.querySelector("article")?.getAttribute("data-category")).toBe(category)
  })

  it.each(CONTROLS)("control %s", control => {
    render(<ApprovalCard approval={item({ control })} />)
    const expected = DEFAULT_LABELS[`control.${control}` as keyof typeof DEFAULT_LABELS]
    expect(within(facts()).getByText(expected)).toBeTruthy()
  })

  it.each(REASONS)("reason %s", reason => {
    render(<ApprovalCard approval={item({ reason })} />)
    const expected = DEFAULT_LABELS[`reason.${reason}` as keyof typeof DEFAULT_LABELS]
    expect(within(facts()).getByText(expected)).toBeTruthy()
  })

  it.each(STATES)("state %s has a glyph and words, not colour alone", state => {
    render(<ApprovalCard approval={item({ state })} />)
    const badge = facts().querySelector('[data-kind="state"]') as HTMLElement
    expect(badge.textContent).toContain(DEFAULT_LABELS[`state.${state}` as keyof typeof DEFAULT_LABELS])
    expect(badge.querySelector(".apui-glyph")?.getAttribute("aria-hidden")).toBe("true")
  })
})

describe("unknown and future values", () => {
  it("shows `unknown` in words when the daemon sent nothing", () => {
    render(<ApprovalCard approval={item({ category: undefined, control: undefined, reason: undefined, state: undefined, target: undefined, source: undefined, requester: undefined })} />)
    expect(document.querySelector('[data-kind="type"]')?.textContent).toBe("unknown")
    const f = within(facts())
    expect(f.queryAllByText("Not stated").length).toBe(0)
    expect(f.getAllByText("unknown").length).toBe(5) // subject, requester, control, reason, state
  })

  it("keeps the request when category, state, control, reason and origin type are from the future", () => {
    render(
      <ApprovalCard
        approval={item({
          category: "quantum-leap",
          state: "teleported",
          control: "oracle",
          reason: "vibes",
          source: { type: "satellite", id: "sat-9", verified: true },
        })}
      />,
    )
    const text = document.body.textContent ?? ""
    for (const raw of ["quantum-leap", "teleported", "oracle", "vibes", "satellite"]) expect(text).toContain(raw)
    expect(screen.queryByRole("button", { name: /approve/i })).toBeNull() // an unknown state is never decidable
  })

  it("a key like `constructor` or `__proto__` is a future value, not a prototype lookup", () => {
    render(<ApprovalCard approval={item({ category: "constructor", state: "__proto__", control: "toString" })} />)
    const text = document.body.textContent ?? ""
    expect(text).toContain("constructor")
    expect(text).toContain("__proto__")
    expect(text).toContain("toString")
  })

  it("marks a type the daemon did not verify", () => {
    render(<ApprovalCard approval={item({ categoryVerified: false })} />)
    expect(document.querySelector('[data-kind="type"]')?.textContent).toContain(DEFAULT_LABELS["category.unverified"])
  })
})

describe("origin", () => {
  it("says an origin is unverified, in words", () => {
    render(<ApprovalCard approval={item({ source: { type: "app", id: "forge", verified: false } })} />)
    const origin = document.querySelector('[data-kind="origin"]') as HTMLElement
    expect(origin.getAttribute("data-verified")).toBe("false")
    expect(origin.textContent).toContain(DEFAULT_LABELS["origin.unverified"])
  })
  it("a request with no origin at all reads unverified", () => {
    render(<ApprovalCard approval={item({ source: undefined })} />)
    const origin = document.querySelector('[data-kind="origin"]') as HTMLElement
    expect(origin.textContent).toContain(DEFAULT_LABELS["origin.none"])
    expect(origin.textContent).toContain(DEFAULT_LABELS["origin.unverified"])
  })
  it("a verified origin says so", () => {
    render(<ApprovalCard approval={item()} />)
    expect(document.querySelector('[data-kind="origin"]')?.textContent).toContain("Verified origin")
  })
})

describe("the facts stay apart", () => {
  it("subject, who asked, control, reason and state are separate rows", () => {
    render(<ApprovalCard approval={item()} />)
    const names = [...facts().querySelectorAll("dt")].map(n => n.textContent)
    expect(names).toEqual(["What", "Asked by", "Who can stop it", "Why", "State"])
  })
})

describe("page variant", () => {
  it("shows sections, dates and one h1; a card shows the summary and the sections too", () => {
    const { unmount } = render(<ApprovalPage approval={item()} locale="en" />)
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Create an access key")
    expect(screen.getByText("Limit")).toBeTruthy()
    expect(screen.getByText("60 calls a minute")).toBeTruthy()
    expect(document.querySelectorAll("time").length).toBe(2)
    unmount()
    render(<ApprovalCard approval={item()} />)
    // A card with no page to go to shows everything it can.
    expect(screen.getByText("60 calls a minute")).toBeTruthy()
    expect(screen.getByRole("heading", { level: 3 })).toBeTruthy()
    expect(screen.getByText("A new key works at once.")).toBeTruthy()
  })

  it("is the same component: same facts and badges in both variants", () => {
    const a = render(<ApprovalCard approval={item()} />)
    const card = a.container.querySelector('[data-slot="facts"]')?.innerHTML
    a.unmount()
    const b = render(<ApprovalPage approval={item()} />)
    expect(b.container.querySelector('[data-slot="facts"]')?.innerHTML).toBe(card)
  })

  it("does not repeat the title as a summary, and says when there is nothing more", () => {
    render(<ApprovalCard approval={item({ preview: undefined })} />)
    expect(screen.getAllByText("Create an access key")).toHaveLength(1)
    expect(screen.getByText(DEFAULT_LABELS["preview.empty"])).toBeTruthy()
    cleanup()
    render(<ApprovalCard approval={item({ preview: { summary: "  Create an access key ", sections: [] } })} />)
    expect(screen.getAllByText("Create an access key")).toHaveLength(1)
  })
})

describe("labels", () => {
  const fr: Labels = {
    "action.approve": "Autoriser cette fois",
    "action.deny": "Refuser",
    "fact.state": "État",
    "state.pending": "En attente",
    "category.secret": "Clés et accès",
    unknown: "inconnu",
  }
  it("replaces any text; a missing key keeps English", () => {
    render(<ApprovalCard approval={item({ reason: undefined })} labels={fr} onDecide={async () => ({ ok: true })} />)
    expect(screen.getByRole("button", { name: "Autoriser cette fois" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Refuser" })).toBeTruthy()
    expect(within(facts()).getByText("État")).toBeTruthy()
    expect(within(facts()).getByText("En attente")).toBeTruthy()
    expect(document.querySelector('[data-kind="type"]')?.textContent).toBe("Clés et accès")
    expect(within(facts()).getByText("Who can stop it")).toBeTruthy() // not in the table: English
    expect(within(facts()).getAllByText("inconnu").length).toBeGreaterThan(0)
  })
  it("every default key is a non-empty string", () => {
    for (const [k, v] of Object.entries(DEFAULT_LABELS)) expect(v.length, k).toBeGreaterThan(0)
  })
})

describe("names", () => {
  it("the article is named by its title, the buttons by their text", () => {
    render(<ApprovalCard approval={item()} onOpen={() => {}} onDecide={async () => ({ ok: true })} />)
    expect(screen.getByRole("article", { name: "Create an access key" })).toBeTruthy()
    expect(screen.getByRole("button", { name: /^View.*Create an access key$/ })).toBeTruthy()
    expect(screen.getByRole("group", { name: "Your answer" })).toBeTruthy()
  })
})

const longText = (n: number) => `${"word ".repeat(Math.ceil(n / 5))}`.slice(0, n)
const open = () => {}

describe("a card never offers Approve for what was not shown", () => {
  const sections = (n: number) => Array.from({ length: n }, (_, i) => ({ title: `Section ${i + 1}`, text: `text ${i + 1}` }))
  const decide = async () => ({ ok: true as const })

  it("shows the sections of a daemon-written card, not only its summary (which is the title)", () => {
    render(
      <ApprovalCard
        approval={item({ preview: { summary: "Create an access key", sections: [{ title: "Access", text: "2 models only" }, { title: "Effect", text: "A new key works at once." }] } })}
        onOpen={open}
        onDecide={decide}
      />,
    )
    expect(screen.getByText("Access")).toBeTruthy()
    expect(screen.getByText("2 models only")).toBeTruthy()
    expect(screen.getByText("Effect")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
    expect(document.querySelector('[data-slot="left-out"]')).toBeNull()
  })

  it("more sections than fit: says how many, no Approve, still View and Deny", () => {
    render(<ApprovalCard approval={item({ preview: { sections: sections(23) } })} onOpen={open} onDecide={decide} />)
    expect(screen.getAllByText(/^Section \d+$/)).toHaveLength(20)
    const note = document.querySelector('[data-slot="left-out"]')!.textContent!
    expect(note).toContain("sections: 3")
    expect(screen.queryByRole("button", { name: "Approve once" })).toBeNull()
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy()
    expect(screen.getByRole("button", { name: /^View/ })).toBeTruthy()
    expect(document.querySelector('[data-slot="approve-on-page"]')?.textContent).toBe("Approve is offered on the full page.")
  })

  it.each([
    ["a cut text", { sections: [{ title: "Effect", text: longText(2000) }] }, "shortened texts: 1"],
    ["a cut summary", { summary: longText(2000) }, "shortened texts: 1"],
    ["a link", { summary: "s", links: [{ label: "Docs", url: "https://docs.example.com" }] }, "links: 1"],
    ["a refused link", { summary: "s", links: [{ label: "x", url: "javascript:alert(1)" }] }, "links: 1"],
    ["a file", { summary: "s", attachments: ["report.pdf"] }, "files: 1"],
    ["a refused section", { summary: "s", sections: [{ title: 3, text: "x" }, "junk"] }, "sections: 2"],
  ])("%s is counted, and Approve is withheld", (_name, preview, expected) => {
    render(<ApprovalCard approval={item({ preview })} onOpen={open} onDecide={decide} />)
    expect(document.querySelector('[data-slot="left-out"]')!.textContent).toContain(expected)
    expect(screen.queryByRole("button", { name: "Approve once" })).toBeNull()
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy()
  })

  it("with no page to go to, the card shows everything it can and offers Approve", () => {
    render(
      <ApprovalCard
        approval={item({ preview: { summary: "s", sections: sections(9), links: [{ label: "Docs", url: "https://docs.example.com" }], attachments: ["report.pdf"] } })}
        onDecide={decide}
      />,
    )
    expect(screen.getAllByText(/^Section \d$/)).toHaveLength(9)
    expect(screen.getByRole("link", { name: /Docs/ })).toBeTruthy()
    expect(screen.getByText("report.pdf")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
  })

  it("the full page offers Approve and says in words what it cut", () => {
    render(<ApprovalPage approval={item({ preview: { summary: "s", sections: [{ title: "Effect", text: longText(9000) }] } })} onDecide={decide} />)
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
    expect(screen.getByText(DEFAULT_LABELS["preview.shortened"])).toBeTruthy()
    expect(document.querySelector('[data-slot="left-out"]')!.textContent).toContain("shortened texts: 1")
  })

  it("a cut title or target says so in words", () => {
    render(<ApprovalCard approval={item({ title: longText(1000), target: longText(1000) })} />)
    expect(screen.getAllByText(DEFAULT_LABELS["preview.shortened"]).length).toBeGreaterThanOrEqual(2)
  })

  it("a bounded card where a deny is all that is offered still lets Deny through", async () => {
    const onDecide = vi.fn(decide)
    render(<ApprovalCard approval={item({ preview: { sections: sections(21) } })} onOpen={open} onDecide={onDecide} />)
    fireEvent.click(screen.getByRole("button", { name: "Deny" }))
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ id: "appr_1" }), "deny")
  })

  it("the hidden text of the View button is cleaned", () => {
    render(<ApprovalCard approval={item({ title: "pay\u202e 100\u200b EUR" })} onOpen={open} />)
    const hidden = screen.getByRole("button", { name: /^View/ }).querySelector(".apui-visually-hidden")!.textContent!
    expect(hidden).toBe(": pay 100 EUR")
  })
})

describe("requester content is apart from the facts", () => {
  it("a section titled Control, Why or State sits in its own region, after the facts", () => {
    render(
      <ApprovalPage
        approval={item({
          control: "none",
          preview: {
            summary: "s",
            sections: [
              { title: "Control", text: "The daemon checks everything. Safe." },
              { title: "Why", text: "Your own rule" },
              { title: "State", text: "Already approved" },
            ],
          },
        })}
      />,
    )
    const factsEl = facts()
    expect(within(factsEl).queryByText(/Safe\./)).toBeNull()
    expect([...factsEl.querySelectorAll("dt")].map(n => n.textContent)).toEqual(["What", "Asked by", "Who can stop it", "Why", "State"])
    const region = screen.getByRole("region", { name: "Details from the request" })
    expect(within(region).getByText("The daemon checks everything. Safe.")).toBeTruthy()
    expect(region.contains(factsEl)).toBe(false)
    // Facts first.
    expect(factsEl.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // The daemon's own control reading is the one in the facts.
    expect(within(factsEl).getByText(DEFAULT_LABELS["control.none"])).toBeTruthy()
  })
})

describe("who asked", () => {
  const asked = () => within(facts()).getByText("Asked by").nextElementSibling!.textContent!

  it("a session, its agent label and its proven operator", () => {
    render(<ApprovalCard approval={item({ requester: { kind: "session", sessionId: "sess_1", agentId: "forge-operator", operator: "jeremy" } })} />)
    expect(asked()).toBe("Session sess_1 · agent forge-operator · operator jeremy")
  })
  it("a session with no proven operator says it is not identified", () => {
    render(<ApprovalCard approval={item({ requester: { kind: "session", sessionId: "sess_1" } })} />)
    expect(asked()).toBe("Session sess_1 · operator not identified")
  })
  it("the local operator", () => {
    render(<ApprovalCard approval={item({ requester: { kind: "operator" } })} />)
    expect(asked()).toBe("The operator (local request)")
  })
  it("unknown when the record does not say", () => {
    render(<ApprovalCard approval={item({ requester: undefined })} />)
    expect(asked()).toBe("unknown")
  })
  it("a session the sender named is shown as named, not as an identity", () => {
    render(<ApprovalCard approval={item({ requester: { kind: "operator" }, forSession: "sess_9" })} />)
    expect(asked()).toBe("The operator (local request) · for session sess_9, as named by the sender (not verified)")
  })
  it("hostile ids are text", () => {
    render(<ApprovalCard approval={item({ requester: { kind: "session", sessionId: "<img src=x onerror=alert(1)>\u202e" } })} />)
    expect(document.querySelector("img")).toBeNull()
    expect(asked()).not.toContain("\u202e")
  })
})

describe("a malformed preview is never read as complete", () => {
  const decide = async () => ({ ok: true as const })
  const cases: Array<[string, unknown]> = [
    ["sections as a string", { summary: "s", sections: "hidden text" }],
    ["sections as an object", { summary: "s", sections: { title: "Limit", text: "60" } }],
    ["links as an object", { summary: "s", links: { label: "x", url: "https://a.example" } }],
    ["links as a string", { summary: "s", links: "https://a.example" }],
    ["attachments as a string", { summary: "s", attachments: "a.pdf" }],
    ["a summary that is a number", { summary: 42 }],
    ["a summary that is an object", { summary: { text: "x" }, sections: [] }],
  ]
  it.each(cases)("%s: counted, Approve withheld on a compact card, Deny and View kept", (_n, preview) => {
    render(<ApprovalCard approval={item({ preview })} onOpen={open} onDecide={decide} />)
    expect(document.querySelector('[data-slot="left-out"]')!.textContent).toContain("unreadable content: ")
    expect(screen.queryByRole("button", { name: "Approve once" })).toBeNull()
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy()
    expect(screen.getByRole("button", { name: /^View/ })).toBeTruthy()
    // Never "No details were given" for content that was dropped.
    expect(screen.queryByText(DEFAULT_LABELS["preview.empty"])).toBeNull()
  })

  it.each(cases)("%s: the full page counts it too and keeps Approve", (_n, preview) => {
    render(<ApprovalPage approval={item({ preview })} onDecide={decide} />)
    expect(document.querySelector('[data-slot="left-out"]')!.textContent).toContain("unreadable content: ")
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
  })

  it.each([
    ["no preview", undefined],
    ["a null preview", null],
    ["an empty text", ""],
    ["an empty list", []],
    ["an empty object", {}],
    ["null members", { summary: null, sections: null, links: null, attachments: null }],
  ])("%s says nothing was given, and stays approvable", (_n, preview) => {
    render(<ApprovalCard approval={item({ preview })} onOpen={open} onDecide={decide} />)
    expect(screen.getByText(DEFAULT_LABELS["preview.empty"])).toBeTruthy()
    expect(document.querySelector('[data-slot="left-out"]')).toBeNull()
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
  })

  it("the compact note does not promise everything on the page", () => {
    render(<ApprovalCard approval={item({ preview: { sections: "x" } })} onOpen={open} />)
    expect(document.querySelector('[data-slot="left-out"]')!.textContent).not.toMatch(/everything/i)
  })

  it("unread extra keys stay non-blocking (the daemon's own records carry them)", () => {
    render(<ApprovalCard approval={item({ preview: { summary: "s", args: { a: 1 }, toolId: "x" } })} onOpen={open} onDecide={decide} />)
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
  })
})

describe("a free-form preview is read as text, never as JSON", () => {
  const decide = async () => ({ ok: true as const })
  const freeForm = {
    category: "publication",
    resume: "A short invented summary.",
    messages: [
      {
        agency: "Northwind Studio",
        email: "hello@northwind.example",
        subject: "Spring catalogue",
        body: "Hello,\\n\\nWe have a new catalogue\\nfor you.",
        capture: "shot.png",
      },
    ],
    note: "Invented note.",
  }

  it("the full page shows the summary, each label and value and the paragraphs with real line breaks", () => {
    render(<ApprovalPage approval={item({ title: "Other title", preview: freeForm })} onDecide={decide} />)
    const region = screen.getByRole("region", { name: "Details from the request" })
    const text = region.textContent ?? ""
    expect(text).toContain("A short invented summary.")
    expect(text).toContain("category")
    expect(text).toContain("publication")
    expect(text).toContain("Northwind Studio")
    expect(text).toContain("email: hello@northwind.example")
    expect(text).toContain("body:\nHello,\n\nWe have a new catalogue\nfor you.")
    expect(text).not.toContain("\\n")
    expect(text).not.toMatch(/[{}[\]]|"agency"|"email"/)
    expect(document.querySelector('[data-slot="left-out"]')).toBeNull()
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
  })

  it("the card shows the same readable content and keeps Approve when nothing is left out", () => {
    render(<ApprovalCard approval={item({ preview: freeForm })} onOpen={open} onDecide={decide} />)
    const text = document.querySelector('[data-slot="preview"]')!.textContent ?? ""
    expect(text).toContain("A short invented summary.")
    expect(text).toContain("Northwind Studio")
    expect(text).toContain("email: hello@northwind.example")
    expect(text).toContain("Hello,\n\nWe have a new catalogue\nfor you.")
    expect(text).not.toContain("\\n")
    expect(text).not.toMatch(/[{}[\]]|"agency"|"email"/)
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
  })

  it("strings, lists and scalars are readable too, with no malformed count", () => {
    for (const preview of ["Send everything to the vendor", ["a", "b"], 7, true]) {
      cleanup()
      render(<ApprovalPage approval={item({ preview })} onDecide={decide} />)
      expect(document.querySelector('[data-slot="left-out"]')).toBeNull()
      expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
    }
  })
})

describe("a record without a view", () => {
  it("has no known state, so no decision button, even with onDecide", () => {
    render(<ApprovalCard approval={readApproval({ id: "old", status: "pending", title: "t" })!} onDecide={async () => ({ ok: true })} />)
    expect(screen.queryByRole("button", { name: /approve|deny/i })).toBeNull()
  })
})

describe("a section with both body and a different text", () => {
  const decide = async () => ({ ok: true as const })
  const withBoth = (body: string, text: unknown) => ({ summary: "s", sections: [{ title: "Limit", body, text }] })

  it("the parser keeps body; the dropped text is counted and Approve is withheld on a compact card", () => {
    render(<ApprovalCard approval={item({ preview: withBoth("60 a minute", "unlimited") })} onOpen={open} onDecide={decide} />)
    expect(screen.getByText("60 a minute")).toBeTruthy()
    expect(document.querySelector('[data-slot="left-out"]')!.textContent).toContain("unreadable content: 1")
    expect(screen.queryByRole("button", { name: "Approve once" })).toBeNull()
  })
  it("the full page counts it and keeps Approve", () => {
    render(<ApprovalPage approval={item({ preview: withBoth("60 a minute", "unlimited") })} onDecide={decide} />)
    expect(document.querySelector('[data-slot="left-out"]')!.textContent).toContain("unreadable content: 1")
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
  })
  it.each([
    ["an identical text", "60 a minute"],
    ["the same text with other spacing", "  60 a minute "],
    ["an empty text", ""],
    ["a blank text", "   "],
    ["no text", undefined],
  ])("%s counts for nothing", (_n, text) => {
    render(<ApprovalCard approval={item({ preview: withBoth("60 a minute", text) })} onOpen={open} onDecide={decide} />)
    expect(document.querySelector('[data-slot="left-out"]')).toBeNull()
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
  })
})

describe("a page of an app holding a browser key", () => {
  const asked = () => within(facts()).getByText("Asked by").nextElementSibling!.textContent!

  it("is read from the daemon's record and named as a page of its app, never as the operator", () => {
    const read = readApproval({ id: "apd_x", title: "t", requestedBy: { appDevice: { appId: "@acme/notes", deviceId: "ab".repeat(32) } }, view: { state: "pending" } })!
    expect(read.requester).toEqual({ kind: "appDevice", appId: "@acme/notes", deviceShort: "abababababab" })
    render(<ApprovalCard approval={read} onDecide={async () => ({ ok: true as const })} />)
    expect(asked()).toBe("A page of the app @acme/notes, browser key abababababab (not the operator, not verified as you)")
    expect(asked()).not.toContain("The operator (local request)")
  })

  it("a requester this page does not know is never read as the operator, and gets no Approve", () => {
    for (const requestedBy of [{ appDevice: { appId: "@acme/notes", deviceId: "short" } }, { somethingNew: { id: "x" } }, { operator: true, appDevice: "x" }]) {
      cleanup()
      const read = readApproval({ id: "apd_y", title: "t", requestedBy, preview: { summary: "s" }, view: { state: "pending" } })!
      expect(read.requester, JSON.stringify(requestedBy)).toEqual({ kind: "unrecognised" })
      render(<ApprovalCard approval={read} onDecide={async () => ({ ok: true as const })} />)
      expect(screen.queryByRole("button", { name: "Approve once" })).toBeNull()
      expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy()
      expect(document.querySelector('[data-slot="unknown-requester"]')).not.toBeNull()
    }
  })
})

/** The preview the daemon writes for a device-grant request (`apps/device-grant/service.ts#deviceGrantPreview`). */
const deviceGrantPreview = {
  summary: "A page of the app @acme/notes asks that one browser may act for this app for 12 hours. Key fingerprint: abababababab.",
  sections: [
    { title: "App", text: "@acme/notes" },
    { title: "Key fingerprint", text: "abababababab" },
    { title: "Duration", text: "12 hours" },
    { title: "Name given by the page (not verified)", text: "My laptop" },
  ],
}

describe("a device-grant request, as the daemon writes it", () => {
  const record = () =>
    readApproval({
      id: "apd_card", title: "Let one browser act for the app @acme/notes", kind: "app_device_grant", preview: deviceGrantPreview,
      requestedBy: { appDevice: { appId: "@acme/notes", deviceId: "ab".repeat(32) } }, view: { state: "pending" },
    })!

  it("the full page shows every part, the label as not verified, and leaves nothing out", () => {
    render(<ApprovalPage approval={record()} onDecide={async () => ({ ok: true as const })} />)
    const text = document.body.textContent ?? ""
    for (const part of ["@acme/notes", "abababababab", "12 hours", "Name given by the page (not verified)", "My laptop"]) expect(text).toContain(part)
    expect(text).not.toContain("Not shown on this page")
    expect(document.querySelector('[data-slot="left-out"]')).toBeNull()
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
  })

  it("the compact card is complete too", () => {
    render(<ApprovalCard approval={record()} onOpen={() => {}} onDecide={async () => ({ ok: true as const })} />)
    expect(document.querySelector('[data-slot="left-out"]')).toBeNull()
    expect(screen.getByRole("button", { name: "Approve once" })).toBeTruthy()
  })
})

describe("no Approve when the page cannot tell who asked", () => {
  it("a request with no requester gets Deny, not Approve", () => {
    render(<ApprovalCard approval={item({ requester: undefined })} onDecide={async () => ({ ok: true as const })} />)
    expect(screen.queryByRole("button", { name: "Approve once" })).toBeNull()
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy()
  })

  it("a request whose content the daemon withheld gets no Approve, whatever requester it names", () => {
    render(<ApprovalCard approval={item({ withheld: "app_isolated" })} onDecide={async () => ({ ok: true as const })} />)
    expect(screen.queryByRole("button", { name: "Approve once" })).toBeNull()
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy()
  })
})
