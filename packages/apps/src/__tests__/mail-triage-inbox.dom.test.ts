/** The "To answer" page: the list the latest pass recorded, read through the simulated host bridge. */
import { afterEach, describe, expect, it } from "vitest"
import { all, base, closeWindows, mailbox, mount, ok, settle } from "./mail-triage-dom-helpers.js"

afterEach(async () => {
  await settle()
  closeWindows()
})

const DAY = 86_400_000
const ago = (days: number) => new Date(Date.now() - days * DAY - 3_600_000).toISOString()

const waitingFile = (items: unknown[]) => ({
  exists: true,
  content: { updated_at: "2026-12-23T08:00:00.000Z", run_id: "run-1", items },
})

const withWaiting = (items: unknown[] | null, mailboxes?: unknown[]) => ({
  ...base({}, mailboxes),
  app_data_read: (args: Record<string, unknown>) =>
    args.path === "waiting.json"
      ? ok(items === null ? { exists: false } : waitingFile(items))
      : ok({ exists: true, content: { connection: "conn-a", mailbox: null } }),
})

describe("to-answer page", () => {
  it("lists the waiting mails with their reason, age and reply state", async () => {
    const { doc } = mount(
      withWaiting([
        { id: "m-1", thread_id: "t-1", from: "Maya <maya@example.org>", subject: "Lunch?", reason: "A real person wrote to you", received_at: ago(3), run_id: "run-1" },
        { id: "m-2", from: "billing@example.com", subject: "Payment failed", reason: "A payment failed", run_id: "run-1" },
      ]),
      "/inbox",
    )
    await settle()
    const rows = all(doc, "[data-waiting]")
    expect(rows).toHaveLength(2)
    expect(rows[0]!.querySelector("[data-slot=reason]")?.textContent).toBe("A real person wrote to you")
    expect(rows[0]!.querySelector("[data-age]")?.textContent).toBe("3 days")
    expect(rows[0]!.querySelector("[data-slot=reply]")?.textContent).toBe("Nothing")
    expect(rows[0]!.querySelector("a")?.getAttribute("href")).toBe("#/thread/t-1")
    expect(rows[1]!.querySelector("a")).toBeNull()
    expect(rows[1]!.querySelector("[data-measure=none]")?.textContent).toBe("Not measured")
  })

  it("says nobody is waiting, with the last pass, when the list is empty", async () => {
    const { doc } = mount(withWaiting([]), "/inbox")
    await settle()
    expect(doc.querySelector("[data-state='inbox.empty.title']")?.textContent).toContain("Nobody is waiting for an answer")
    expect(doc.querySelector("[data-slot=last-run]")?.textContent).toContain("2026-12-23 08:00")
  })

  it("says so when no pass was recorded", async () => {
    const { doc } = mount(withWaiting(null), "/inbox")
    await settle()
    expect(doc.querySelector("[data-state='inbox.empty.title']")).not.toBeNull()
    expect(doc.querySelector("[data-slot=last-run]")?.textContent).toBe("No pass has been recorded yet.")
  })

  it("shows an error with a retry when the list cannot be read", async () => {
    const read = withWaiting([]).app_data_read
    const handlers = {
      ...withWaiting([]),
      app_data_read: (args: Record<string, unknown>) => (args.path === "waiting.json" ? { content: [{ type: "text", text: "boom" }], isError: true } : read(args)),
    }
    const { doc } = mount(handlers, "/inbox")
    await settle()
    expect(doc.querySelector("[data-state='inbox.error.title']")).not.toBeNull()
  })
})

describe("to-answer page, mailbox problems", () => {
  it("covers the page with the no-mailbox state", async () => {
    const handlers = { ...withWaiting([]), app_data_read: () => ok({ exists: true, content: { connection: null, mailbox: null } }) }
    const { doc } = mount(handlers, "/inbox")
    await settle()
    expect(doc.querySelector("[data-state='state.noMailbox.title']")).not.toBeNull()
    expect(doc.querySelector("[data-slot=inbox]")).toBeNull()
  })

  it("covers the page with the unreachable state, with a retry", async () => {
    const handlers = { ...withWaiting([]), mcp_imported_call: () => ({ content: [{ type: "text", text: "down" }], isError: true }) }
    const { doc } = mount(handlers, "/inbox")
    await settle()
    expect(doc.querySelector("[data-state='state.unreachable.title']")).not.toBeNull()
    expect(doc.querySelector("[data-action=retry]")).not.toBeNull()
  })
})

describe("thread page", () => {
  const thread = (extra: Record<string, unknown> = {}) => ({
    thread: { id: "t-1", messages: [{ id: "m1", from: "maya@example.org", to: "box-one@example.com", subject: "Lunch?", text: "Noon works?", timestamp: "2026-12-22T09:00:00.000Z" }], ...extra },
  })
  const handlers = (mailboxes: unknown[], extra: Record<string, unknown> = {}, settings: Record<string, unknown> = {}) => {
    const h = base({}, mailboxes, settings)
    return {
      ...h,
      mcp_imported_call: (args: Record<string, unknown>) => (args.toolName === "mailbox_get_thread" ? ok(thread(extra)) : ok({ mailboxes })),
    }
  }

  it("reads the thread from the chosen mailbox and links to the thread's own address", async () => {
    const boxes = [mailbox("box-one", { webUrl: "https://mail.example.com/u/0" }), mailbox("box-two", { webUrl: "https://mail.example.com/u/1" })]
    const { doc, calls, opened, click } = mount(handlers(boxes, { webUrl: "https://mail.example.com/u/1/#thread/t-1" }, { mailbox: "box-two" }), "/thread/t-1")
    await settle()
    const read = calls.find(c => c.tool === "mcp_imported_call" && (c.args as { toolName?: string }).toolName === "mailbox_get_thread")!
    expect(read.args).toMatchObject({ alias: "conn-a", args: { mailbox: "box-two", thread_id: "t-1" } })
    expect(doc.querySelector("[data-slot=thread]")?.textContent).toContain("Noon works?")
    const link = doc.querySelector("#view [data-action=open-mailbox]")!
    expect(link.getAttribute("href")).toBe("https://mail.example.com/u/1/#thread/t-1")
    click("#view [data-action=open-mailbox]")
    expect(opened).toEqual(["https://mail.example.com/u/1/#thread/t-1"])
  })

  it("falls back to the chosen mailbox's own address, not the first account's", async () => {
    const boxes = [mailbox("box-one", { webUrl: "https://mail.example.com/u/0" }), mailbox("box-two", { webUrl: "https://mail.example.com/u/1" })]
    const { doc } = mount(handlers(boxes, {}, { mailbox: "box-two" }), "/thread/t-1")
    await settle()
    expect(doc.querySelector("#view [data-action=open-mailbox]")?.getAttribute("href")).toBe("https://mail.example.com/u/1")
  })

  it("shows no link, and never guesses one, when the connector gives no web address", async () => {
    const { doc } = mount(handlers([mailbox("box-one", { driver: "gmail" })]), "/thread/t-1")
    await settle()
    const topbarLinks = all(doc, "#view a[data-action=open-mailbox]")
    expect(topbarLinks).toHaveLength(0)
    expect(doc.querySelector("[data-slot=no-link]")?.textContent).toContain("Not measured")
  })

  it("refuses a non-http thread address", async () => {
    const { doc } = mount(handlers([mailbox("box-one")], { webUrl: "javascript:alert(1)" }), "/thread/t-1")
    await settle()
    expect(doc.querySelector("#view [data-action=open-mailbox]")).toBeNull()
  })
})
