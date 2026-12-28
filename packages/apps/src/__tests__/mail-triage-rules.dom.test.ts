/** The "Rules" page shows exactly what `mailtriage.rules.get` returned. */
import { afterEach, describe, expect, it } from "vitest"
import { all, base, closeWindows, mount, ok, settle } from "./mail-triage-dom-helpers.js"

afterEach(async () => {
  await settle()
  closeWindows()
})

const RULES = {
  guard: "-is:starred -from:boss@example.com",
  never_file: ["boss@example.com", "invoice from accounting"],
  families: [
    { id: "news", name: "Newsletters", enabled: true, rank: 0, action: "label", label_name: "Triage/News", query: "(category:promotions) -is:starred", cap: 40 },
    { id: "alerts", name: "Alerts", enabled: false, rank: 1, action: "archive", label_name: null, query: null, cap: 100 },
    { id: "receipts", name: "Receipts", enabled: true, rank: 2, action: "label", label_name: "Receipts", query: "(from:(billing@example.com)) -is:starred", cap: 100 },
  ],
}

describe("rules page", () => {
  it("shows the families in the tool's order, with their exact queries, cap and guard", async () => {
    const { doc, calls } = mount(base({ "mailtriage.rules.get": () => ok(RULES) }), "/rules")
    await settle()
    expect(calls.some(c => c.tool === "mailtriage.rules.get")).toBe(true)
    const families = all(doc, "[data-family]")
    expect(families.map(f => f.getAttribute("data-family"))).toEqual(["news", "alerts", "receipts"])
    expect(all(doc, "[data-slot=query]").map(q => q.textContent)).toEqual([RULES.families[0]!.query, RULES.families[2]!.query])
    expect(all(doc, "[data-slot=cap]").map(c => c.textContent)).toEqual(["40", "100", "100"])
    expect(all(doc, "[data-slot=action]").map(c => c.textContent)).toEqual(["label", "archive", "label"])
    expect(all(doc, "[data-slot=label]").map(c => c.textContent)).toEqual(["Triage/News", "No label", "Receipts"])
    expect(families[1]!.textContent).toContain("Switched off")
    expect(doc.querySelector("[data-slot=guard]")?.textContent).toBe(RULES.guard)
    expect(all(doc, "[data-slot=never-file] li").map(li => li.textContent)).toEqual(RULES.never_file)
  })

  it("numbers each family once: the ordered list numbers it, the heading does not repeat it", async () => {
    const { doc } = mount(base({ "mailtriage.rules.get": () => ok(RULES) }), "/rules")
    await settle()
    const list = doc.querySelector("[data-slot=families]")!
    expect(list.tagName).toBe("OL")
    expect(all(doc, "[data-family] > b").map(h => h.textContent)).toEqual(["Newsletters", "Alerts", "Receipts"])
  })

  it("says the 7-day count is not measured, and offers no form", async () => {
    const { doc } = mount(base({ "mailtriage.rules.get": () => ok(RULES) }), "/rules")
    await settle()
    expect(all(doc, "[data-family] [data-measure=none]")).toHaveLength(3)
    expect(doc.querySelector("#view input, #view textarea, #view form")).toBeNull()
  })

  it("shows an error when the rules cannot be read", async () => {
    const { doc } = mount(base({ "mailtriage.rules.get": () => ({ content: [{ type: "text", text: "no rules" }], isError: true }) }), "/rules")
    await settle()
    expect(doc.querySelector("[data-state='rules.error.title']")).not.toBeNull()
  })

  it("stays readable under a banner when no mailbox is connected", async () => {
    const handlers = { ...base({ "mailtriage.rules.get": () => ok(RULES) }), app_data_read: () => ok({ exists: true, content: { connection: null, mailbox: null } }) }
    const { doc } = mount(handlers, "/rules")
    await settle()
    expect(doc.querySelector("[data-state='state.noMailbox.title']")).not.toBeNull()
    expect(all(doc, "[data-family]")).toHaveLength(3)
  })
})
