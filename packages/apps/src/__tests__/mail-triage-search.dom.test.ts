/** Search the mailbox from the screen; a result opens its conversation. */
import { afterEach, describe, expect, it } from "vitest"
import { all, base, closeWindows, mailbox, mount, ok, settle } from "./mail-triage-dom-helpers.js"

afterEach(async () => {
  await settle()
  closeWindows()
})

const hit = (id: string, threadId: string, subject: string) => ({ id, threadId, from: "maya@example.org", subject, snippet: "snippet text", timestamp: "2026-12-22T09:00:00.000Z" })

const handlers = (items: unknown[]) => {
  const boxes = [mailbox("box-one")]
  return {
    ...base({}, boxes),
    mcp_imported_call: (args: Record<string, unknown>) => (args.toolName === "mailbox_search" ? ok({ items, truncated: false }) : ok({ mailboxes: boxes })),
  }
}

describe("search page", () => {
  it("is reached from the page head, not from the bottom bar", async () => {
    const { doc } = mount(handlers([]), "/inbox")
    await settle()
    expect(doc.querySelector("#view a[href='#/search']")).not.toBeNull()
    expect(all(doc, ".as-tabbar .as-tab")).toHaveLength(4)
    expect(all(doc, ".as-tabbar a[href='#/search'], .nav a[href='#/search']")).toHaveLength(0)
  })

  it("searches the chosen mailbox and links each result to its thread", async () => {
    const { doc, calls, submit, type } = mount(handlers([hit("m1", "t-1", "Lunch?"), hit("m2", "t-2", "Agenda")]), "/search")
    await settle()
    type("input[name=q]", "from:maya")
    submit("form[data-action=search]")
    await settle()
    const call = calls.find(c => (c.args as { toolName?: string }).toolName === "mailbox_search")!
    expect(call.args).toMatchObject({ alias: "conn-a", args: { mailbox: "box-one", query: "from:maya" } })
    expect(all(doc, "[data-hit] a").map(a => a.getAttribute("href"))).toEqual(["#/thread/t-1", "#/thread/t-2"])
  })

  it("says nothing matches when the result is empty, and ignores a blank query", async () => {
    const { doc, calls, submit, type } = mount(handlers([]), "/search")
    await settle()
    type("input[name=q]", "   ")
    submit("form[data-action=search]")
    await settle()
    expect(calls.some(c => (c.args as { toolName?: string }).toolName === "mailbox_search")).toBe(false)
    type("input[name=q]", "nothing")
    submit("form[data-action=search]")
    await settle()
    expect(doc.querySelector("[data-slot=no-results]")?.textContent).toBe("Nothing matches this search.")
  })

  it("shows an error state, not 'nothing matches', when the mailbox's error comes back nested in a successful result", async () => {
    const boxes = [mailbox("box-one")]
    const limited = "GmailProvider: Gmail API error 403: Quota exceeded for quota metric 'Queries' per minute per user"
    const nested = { content: [{ type: "text" as const, text: JSON.stringify({ isError: true, content: [{ type: "text", text: limited }] }) }] }
    const { doc, submit, type } = mount({ ...base({}, boxes), mcp_imported_call: args => (args.toolName === "mailbox_search" ? nested : ok({ mailboxes: boxes })) }, "/search")
    await settle()
    type("input[name=q]", "from:maya")
    submit("form[data-action=search]")
    await settle()
    expect(doc.querySelector("[data-state='search.error.title']")).not.toBeNull()
    expect(doc.querySelector("[data-slot=no-results]")).toBeNull()
  })
})
