import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { ApprovalList, filterApprovals, filterOptions, ORIGIN_UNVERIFIED, readApproval, readApprovalList, type ApprovalItem } from "../index.js"
import { CATEGORIES, item } from "./fixtures.js"

afterEach(cleanup)

const forge = item({ id: "a", title: "Forge key", category: "secret", source: { type: "app", id: "forge", verified: true } })
const mail = item({ id: "b", title: "Send mail", category: "outbound", source: { type: "app", id: "mail", verified: true } })
const shell = item({ id: "c", title: "Run shell", category: "tool", source: { type: "harness", id: "claude", verified: true } })
const stranger = item({ id: "d", title: "Mystery", category: "money", source: { type: "app", id: "forge", verified: false } })
const nobody = item({ id: "e", title: "Orphan", category: "code", source: undefined })
const future = item({ id: "f", title: "Future", category: "quantum-leap", source: { type: "satellite", id: "s1", verified: true } })
const all = [forge, mail, shell, stranger, nobody, future]

const titles = () => screen.getAllByRole("heading", { level: 3 }).map(h => h.textContent)

describe("filterApprovals", () => {
  it("filters by origin, then by category", () => {
    expect(filterApprovals(all, { origin: "app:forge" }).map(a => a.id)).toEqual(["a", "d", "e"])
    expect(filterApprovals(all, { origin: "app:forge", category: "outbound" }).map(a => a.id)).toEqual(["d", "e"])
    expect(filterApprovals(all, { category: "tool" }).map(a => a.id)).toEqual(["c", "d", "e"])
    expect(filterApprovals(all, { origin: "app" }).map(a => a.id)).toEqual(["a", "b", "d", "e"])
  })
  it("no filter hides a request whose origin is not verified or is missing", () => {
    for (const filter of [{ origin: "harness:claude" }, { category: "nothing-like-this" }, { origin: "app:mail", category: "secret" }]) {
      const ids = filterApprovals(all, filter).map(a => a.id)
      expect(ids).toContain("d")
      expect(ids).toContain("e")
    }
  })
  it("an unknown category is a filter value like any other", () => {
    expect(filterApprovals(all, { category: "quantum-leap" }).map(a => a.id)).toEqual(["d", "e", "f"])
  })
  it("offers verified origins only, and every category seen", () => {
    const o = filterOptions(all)
    expect(o.origins).toEqual(["app:forge", "app:mail", "harness:claude", "satellite:s1"])
    expect(o.categories).toEqual(["secret", "outbound", "tool", "money", "code", "quantum-leap"])
  })
  it("a hostile origin id with a colon still matches itself exactly", () => {
    const odd = item({ id: "g", source: { type: "app", id: "a:b", verified: true } })
    expect(filterApprovals([odd], { origin: "app:a:b" })).toHaveLength(1)
    expect(filterApprovals([odd], { origin: "app:a" })).toHaveLength(0)
  })
})

describe("ApprovalList", () => {
  it("renders one card per request, one of each category, with its own type", () => {
    const every = CATEGORIES.map((category, i) => item({ id: `c${i}`, title: `T ${category}`, category }))
    render(<ApprovalList approvals={every} />)
    expect(titles()).toHaveLength(CATEGORIES.length)
    expect(document.querySelectorAll('[data-kind="type"]')).toHaveLength(CATEGORIES.length)
  })

  it("filters from the two selects; unverified origins stay, with a note", () => {
    render(<ApprovalList approvals={all} />)
    expect(titles()).toHaveLength(6)
    fireEvent.change(screen.getByLabelText("Origin"), { target: { value: "app:mail" } })
    expect(titles()).toEqual(["Send mail", "Mystery", "Orphan"])
    expect(screen.getByRole("status").textContent).toContain("3 shown")
    expect(screen.getByRole("status").textContent).toContain("2 kept visible because their origin is not verified")
    expect(document.body.textContent).toContain("Origin not verified: this request is shown whatever the filters say.")
    fireEvent.change(screen.getByLabelText("Type"), { target: { value: "secret" } })
    expect(titles()).toEqual(["Mystery", "Orphan"])
    fireEvent.change(screen.getByLabelText("Origin"), { target: { value: "" } })
    fireEvent.change(screen.getByLabelText("Type"), { target: { value: "" } })
    expect(titles()).toHaveLength(6)
    expect(document.body.textContent).not.toContain("kept visible")
  })

  it("offers a future category in the select, as it is", () => {
    render(<ApprovalList approvals={all} />)
    const options = within(screen.getByLabelText("Type")).getAllByRole("option").map(o => o.textContent)
    expect(options).toContain("quantum-leap")
    expect(options[0]).toBe("All")
  })

  it("can be driven by the app", () => {
    const onFilterChange = vi.fn()
    const { rerender } = render(<ApprovalList approvals={all} filter={{ origin: "harness:claude" }} onFilterChange={onFilterChange} />)
    expect(titles()).toEqual(["Run shell", "Mystery", "Orphan"])
    fireEvent.change(screen.getByLabelText("Type"), { target: { value: "tool" } })
    expect(onFilterChange).toHaveBeenCalledWith({ origin: "harness:claude", category: "tool" })
    // Controlled: nothing changed until the app says so.
    expect(titles()).toEqual(["Run shell", "Mystery", "Orphan"])
    rerender(<ApprovalList approvals={all} filter={{}} onFilterChange={onFilterChange} />)
    expect(titles()).toHaveLength(6)
  })

  it("says when nothing is waiting, and uses the labels table", () => {
    render(<ApprovalList approvals={[]} labels={{ "list.empty": "Rien en attente.", "list.title": "Demandes" }} />)
    expect(screen.getByText("Rien en attente.")).toBeTruthy()
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Demandes")
  })

  it("passes onDecide to every card, each with its own request", async () => {
    const onDecide = vi.fn(async () => ({ ok: true as const }))
    render(<ApprovalList approvals={[forge, mail]} onDecide={onDecide} />)
    fireEvent.click(screen.getAllByRole("button", { name: "Deny" })[1]!)
    expect(onDecide).toHaveBeenCalledWith(expect.objectContaining({ id: "b" }), "deny")
  })

  it("the list is named, filters are labelled and reachable by keyboard", () => {
    render(<ApprovalList approvals={all} />)
    expect(screen.getByRole("region", { name: "Requests" })).toBeTruthy()
    expect(screen.getByRole("group", { name: "Filters" })).toBeTruthy()
    for (const select of screen.getAllByRole("combobox")) {
      select.focus()
      expect(document.activeElement).toBe(select)
    }
  })
})

describe("the daemon's answer", () => {
  const record = {
    id: "appr_9",
    kind: "app-tool:@acme/forge/forge.key_create",
    title: "Create a key",
    status: "pending",
    preview: { summary: "s" },
    requestedAt: "2026-12-23T10:00:00.000Z",
    view: {
      category: "secret",
      categoryVerified: true,
      source: { type: "app", id: "forge", verified: true },
      target: "app:@acme/forge/forge.key_create",
      control: "host",
      reason: "declared-default",
      state: "pending",
    },
  }
  it("reads the view and computes nothing", () => {
    const a = readApproval(record) as ApprovalItem
    expect(a).toMatchObject({ id: "appr_9", category: "secret", categoryVerified: true, state: "pending", control: "host", reason: "declared-default", target: record.view.target })
    expect(a.source).toEqual({ type: "app", id: "forge", verified: true })
  })
  it("reads the kind a request was opened with, and nothing when there is none", () => {
    expect(readApproval({ ...record, kind: "rules_change" })!.kind).toBe("rules_change")
    expect(readApproval({ ...record, kind: 4 })!.kind).toBeUndefined()
    expect(readApproval({ ...record, kind: undefined })!.kind).toBeUndefined()
  })
  it("a record with no view is kept, every fact absent (shown as unknown)", () => {
    const a = readApproval({ id: "old", status: "approved", category: "money", title: "t" }) as ApprovalItem
    expect(a.category).toBeUndefined()
    expect(a.state).toBeUndefined()
    expect(a.categoryVerified).toBe(false)
  })
  it("verified is only ever the boolean true", () => {
    for (const verified of ["true", 1, "yes", null, undefined]) {
      const a = readApproval({ ...record, view: { ...record.view, source: { type: "app", id: "x", verified } } })!
      expect(a.source?.verified).toBe(false)
    }
    expect(readApproval({ ...record, view: { ...record.view, categoryVerified: "true" } })!.categoryVerified).toBe(false)
  })
  it("reads the list body, bare or wrapped, and skips junk without throwing", () => {
    expect(readApprovalList({ approvals: [record, null, 3, { id: "" }, { title: "no id" }, "x", { ...record, id: "appr_10" }] }).map(a => a.id)).toEqual(["appr_9", "appr_10"])
    expect(readApprovalList([record])).toHaveLength(1)
    for (const junk of [undefined, null, 5, "x", {}, { approvals: "no" }]) expect(readApprovalList(junk)).toEqual([])
  })
  it("a malformed source is no source", () => {
    expect(readApproval({ ...record, view: { source: { type: 4, id: "x", verified: true } } })!.source).toBeUndefined()
    expect(readApproval({ ...record, view: { source: "forge" } })!.source).toBeUndefined()
  })
})

describe("showing only the unverified requests", () => {
  it("lists exactly the requests without a verified origin", () => {
    expect(filterApprovals(all, { origin: ORIGIN_UNVERIFIED }).map(a => a.id)).toEqual(["d", "e"])
    expect(filterApprovals(all, { origin: ORIGIN_UNVERIFIED, category: "code" }).map(a => a.id)).toEqual(["e"])
    expect(filterApprovals(all, { origin: ORIGIN_UNVERIFIED, category: "secret" })).toEqual([])
  })
  it("a verified filter still keeps the unverified ones, as before", () => {
    expect(filterApprovals(all, { origin: "app:mail" }).map(a => a.id)).toContain("d")
  })
  it("is an option of the origin select, after All", () => {
    render(<ApprovalList approvals={all} />)
    const options = within(screen.getByLabelText("Origin")).getAllByRole("option")
    expect(options[0]!.textContent).toBe("All")
    expect(options[1]!.textContent).toBe("Unverified origin")
    fireEvent.change(screen.getByLabelText("Origin"), { target: { value: ORIGIN_UNVERIFIED } })
    expect(titles()).toEqual(["Mystery", "Orphan"])
    // Asked for by name: no "kept visible" note, no per-card note.
    expect(document.body.textContent).not.toContain("kept visible")
    expect(document.body.textContent).not.toContain("shown whatever the filters say")
    fireEvent.change(screen.getByLabelText("Type"), { target: { value: "code" } })
    expect(titles()).toEqual(["Orphan"])
  })
})

describe("who asked, read from the record", () => {
  const base = { id: "r", title: "t", status: "pending", view: {} }
  it("a session opened it: its agent label and its operator", () => {
    const a = readApproval({ ...base, requestedBy: { sessionId: "sess_1", agentId: "forge" }, originOperator: "jeremy" })!
    expect(a.requester).toEqual({ kind: "session", sessionId: "sess_1", agentId: "forge", operator: "jeremy" })
  })
  it("a declared operator is never an identity", () => {
    const viaHttp = readApproval({ ...base, requestedBy: { operator: true }, originOperator: "someone", declaredOperator: "other", originSessionId: "sess_9" })!
    expect(viaHttp.requester).toEqual({ kind: "operator" })
    expect(viaHttp.forSession).toBe("sess_9")
    const declared = readApproval({ ...base, requestedBy: { sessionId: "sess_1" }, declaredOperator: "other" })!
    expect(declared.requester).toEqual({ kind: "session", sessionId: "sess_1" })
    expect(JSON.stringify(viaHttp) + JSON.stringify(declared)).not.toMatch(/someone|other/)
  })
  it("nothing recorded reads as absent", () => {
    expect(readApproval({ ...base })!.requester).toBeUndefined()
    expect(readApproval({ ...base, requestedBy: "x" })!.requester).toBeUndefined()
  })
  it("a record that names a requester this page cannot read is unrecognised, never the operator", () => {
    expect(readApproval({ ...base, requestedBy: { sessionId: "" } })!.requester).toEqual({ kind: "unrecognised" })
  })
})

describe("a filter the app sets that the list has no option for", () => {
  it("a bare type is shown as the selection and filters by type", () => {
    render(<ApprovalList approvals={all} filter={{ origin: "app" }} />)
    const select = screen.getByLabelText("Origin") as HTMLSelectElement
    expect(select.value).toBe("app")
    expect(select.selectedOptions[0]!.textContent).toBe("App")
    expect(titles()).toEqual(["Forge key", "Send mail", "Mystery", "Orphan"])
  })
  it("a type:id the list does not hold any more stays selected too", () => {
    render(<ApprovalList approvals={all} filter={{ origin: "app:gone" }} />)
    expect((screen.getByLabelText("Origin") as HTMLSelectElement).value).toBe("app:gone")
  })
})

describe("a category filter the list has no option for", () => {
  it("is shown as the selection, with a readable label for a known type and the raw value otherwise", () => {
    const { unmount } = render(<ApprovalList approvals={[forge]} filter={{ category: "money" }} />)
    const select = screen.getByLabelText("Type") as HTMLSelectElement
    expect(select.value).toBe("money")
    expect(select.selectedOptions[0]!.textContent).toBe("Money")
    unmount()
    render(<ApprovalList approvals={[forge]} filter={{ category: "quantum-leap" }} />)
    expect((screen.getByLabelText("Type") as HTMLSelectElement).selectedOptions[0]!.textContent).toBe("quantum-leap")
  })
})
