import { cleanup, render, screen, within } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import { ApprovalCard, ApprovalPage, DEFAULT_LABELS, type Labels } from "../index.js"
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
    render(<ApprovalCard approval={item({ category: undefined, control: undefined, reason: undefined, state: undefined, target: undefined, source: undefined })} />)
    expect(document.querySelector('[data-kind="type"]')?.textContent).toBe("unknown")
    const f = within(facts())
    expect(f.queryAllByText("Not stated").length).toBe(0)
    expect(f.getAllByText("unknown").length).toBe(4) // subject, control, reason, state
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

describe("the four facts stay apart", () => {
  it("subject, control, reason and state are four separate rows", () => {
    render(<ApprovalCard approval={item()} />)
    const names = [...facts().querySelectorAll("dt")].map(n => n.textContent)
    expect(names).toEqual(["What", "Who can stop it", "Why", "State"])
  })
})

describe("page variant", () => {
  it("shows sections, dates and one h1; the card shows the summary only", () => {
    const { unmount } = render(<ApprovalPage approval={item()} locale="en" />)
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Create an access key")
    expect(screen.getByText("Limit")).toBeTruthy()
    expect(screen.getByText("60 calls a minute")).toBeTruthy()
    expect(document.querySelectorAll("time").length).toBe(2)
    unmount()
    render(<ApprovalCard approval={item()} />)
    expect(screen.queryByText("60 calls a minute")).toBeNull()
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

  it("falls back to the title when there is no preview", () => {
    render(<ApprovalCard approval={item({ preview: undefined })} />)
    expect(screen.getAllByText("Create an access key").length).toBeGreaterThan(1)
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
    expect(within(facts()).getByText("inconnu")).toBeTruthy()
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
