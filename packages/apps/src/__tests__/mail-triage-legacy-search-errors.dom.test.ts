/**
 * The older single-page Mail Triage screen (`mail-triage/ui.ts`): it runs the page's real embedded script in jsdom against a fake host.
 * A mailbox failure reaches the page as a nested `{isError:true}` result inside a successful `app_tool_call` result; the screen must show it, not "No results.".
 */
import { afterEach, describe, expect, it } from "vitest"
import { JSDOM } from "jsdom"
import type { DomMcpAppTool, DomWindow } from "jsdom"
import { MAIL_TRIAGE_HTML, MAIL_TRIAGE_MCP_ALIASES } from "../mail-triage/ui.js"

const windows: DomWindow[] = []
afterEach(() => {
  while (windows.length) windows.pop()!.close()
})
const settle = () => new Promise(resolve => setTimeout(resolve, 60))

const RATE_LIMIT =
  'GmailProvider: Gmail API error 403: {"error":{"code":403,"message":"Quota exceeded for quota metric \'Queries\' and limit \'Queries per minute per user\' of service \'gmail.googleapis.com\'","errors":[{"reason":"rateLimitExceeded"}]}}'

/** What `app_tool_call` really returns: the inner MCP result serialized as the text of a successful outer result. */
const wrap = (inner: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(inner) }] })
const data = (value: unknown) => wrap({ content: [{ type: "text", text: JSON.stringify(value) }] })
const nestedError = (text: string) => wrap({ isError: true, content: [{ type: "text", text }] })

type Search = (query: string) => DomMcpAppTool

function mount(search: Search) {
  const alias = MAIL_TRIAGE_MCP_ALIASES[0]!
  const dom = new JSDOM(MAIL_TRIAGE_HTML, {
    runScripts: "dangerously",
    url: "https://example.test/apps/mail-triage/ui",
    beforeParse(window) {
      window.McpApp = {
        connect: () =>
          Promise.resolve({
            callTool: (_name: string, args: Record<string, unknown>): Promise<DomMcpAppTool> => {
              const tool = args.tool as string
              const inner = args.args as { query?: string }
              if (tool === `imported:${alias}/mailbox_list`) return Promise.resolve(data({ mailboxes: [{ id: "box-one", address: "box-one@example.com", capabilities: { read: true, triage: true } }] }))
              if (tool === `imported:${alias}/mailbox_search`) return Promise.resolve(search(inner.query ?? ""))
              return Promise.resolve(nestedError(`unknown tool ${tool}`))
            },
            updateModelContext: () => Promise.resolve(),
            onTeardown: () => {},
          }),
      }
    },
  })
  windows.push(dom.window)
  const doc = dom.window.document
  const text = (selector: string) => doc.querySelector(selector)?.textContent ?? null
  const searchFor = async (query: string) => {
    ;(doc.getElementById("search-input") as unknown as { value: string }).value = query
    doc.getElementById("search-btn")!.dispatchEvent(new dom.window.Event("click", { bubbles: true }))
    await settle()
  }
  return { doc, text, searchFor }
}

const hit = (id: string, subject: string) => ({ id, threadId: `t-${id}`, from: "maya@example.org", subject, snippet: "s" })
const results = (doc: ReturnType<typeof mount>["doc"]) => doc.getElementById("search-results")!.textContent ?? ""

describe("legacy screen: mailbox errors", () => {
  it("shows a plain rate-limit message in the results area, never 'No results.'", async () => {
    const { doc, text, searchFor } = mount(q => (q === "is:unread" ? data({ items: [] }) : nestedError(RATE_LIMIT)))
    await settle()
    await searchFor("from:maya")
    expect(results(doc)).toBe("The mailbox is limiting requests. Try again in a minute.")
    expect(results(doc)).not.toContain("No results.")
    expect(text("#status")).toContain("Search failed")
  })

  it("treats a 429 as a rate limit too", async () => {
    const { doc, searchFor } = mount(q => (q === "is:unread" ? data({ items: [] }) : nestedError("GmailProvider: Gmail API error 429: Too Many Requests")))
    await settle()
    await searchFor("x")
    expect(results(doc)).toBe("The mailbox is limiting requests. Try again in a minute.")
  })

  it("does not keep the results of an earlier search on screen after a failed one", async () => {
    let failing = false
    const { doc, searchFor } = mount(q => (q !== "is:unread" && failing ? nestedError(RATE_LIMIT) : data({ items: [hit("m1", "Earlier subject")] })))
    await settle()
    await searchFor("first")
    expect(results(doc)).toContain("Earlier subject")
    failing = true
    await searchFor("second")
    expect(results(doc)).not.toContain("Earlier subject")
    expect(results(doc)).toContain("limiting requests")
  })

  it("shows another error's own message as text, escaped", async () => {
    const { doc, searchFor } = mount(q => (q === "is:unread" ? data({ items: [] }) : nestedError("GmailProvider: Gmail API error 500: <img src=x onerror=alert(1)> backend down")))
    await settle()
    await searchFor("x")
    expect(results(doc)).toBe("GmailProvider: Gmail API error 500: <img src=x onerror=alert(1)> backend down")
    expect(doc.querySelectorAll("#search-results img").length).toBe(0)
    expect(results(doc)).not.toContain("No results.")
  })

  it("shows the string of a JSON error text, not the raw JSON", async () => {
    const { doc, searchFor } = mount(q => (q === "is:unread" ? data({ items: [] }) : nestedError(JSON.stringify({ error: "mailbox offline" }))))
    await settle()
    await searchFor("x")
    expect(results(doc)).toBe("mailbox offline")
  })

  it("shows the message of a JSON error text", async () => {
    const { doc, searchFor } = mount(q => (q === "is:unread" ? data({ items: [] }) : nestedError(JSON.stringify({ message: "folder not found", code: 404 }))))
    await settle()
    await searchFor("x")
    expect(results(doc)).toBe("folder not found")
  })

  it("still detects a rate limit whose 403 and quota wording sits inside the JSON", async () => {
    const { doc, searchFor } = mount(q => (q === "is:unread" ? data({ items: [] }) : nestedError(JSON.stringify({ error: { code: 403, message: "Quota exceeded for quota metric" } }))))
    await settle()
    await searchFor("x")
    expect(results(doc)).toBe("The mailbox is limiting requests. Try again in a minute.")
    const again = mount(q => (q === "is:unread" ? data({ items: [] }) : nestedError(JSON.stringify({ message: "Gmail API error 403: rateLimitExceeded" }))))
    await settle()
    await again.searchFor("x")
    expect(results(again.doc)).toBe("The mailbox is limiting requests. Try again in a minute.")
  })

  it("leaves a plain text error, and JSON without a string error or message, as it is", async () => {
    const raw = JSON.stringify({ code: 500 })
    const { doc, searchFor } = mount(q => (q === "is:unread" ? data({ items: [] }) : nestedError(raw)))
    await settle()
    await searchFor("x")
    expect(results(doc)).toBe(raw)
  })

  it("rejects an error at the outer level as well", async () => {
    const { doc, searchFor } = mount(q => (q === "is:unread" ? data({ items: [] }) : { content: [{ type: "text" as const, text: "tool refused" }], isError: true }))
    await settle()
    await searchFor("x")
    expect(results(doc)).toBe("tool refused")
  })

  it("still says 'No results.' for a search that really finds nothing", async () => {
    const { doc, searchFor } = mount(() => data({ items: [] }))
    await settle()
    await searchFor("nothing here")
    expect(results(doc)).toBe("No results.")
  })

  it("keeps the inbox summary dashes on an error, never 0", async () => {
    const { doc, text } = mount(() => nestedError(RATE_LIMIT))
    await settle()
    expect(text("#summary .tile.unread .count")).toBe("\u2013")
    expect(doc.querySelectorAll("#summary .count").length).toBeGreaterThan(0)
    for (let i = 0; i < doc.querySelectorAll("#summary .count").length; i++) expect(doc.querySelectorAll("#summary .count")[i]!.textContent).toBe("\u2013")
    expect(text("#status")).toContain("Inbox summary unavailable")
  })

  it("shows the real count on a summary that succeeds", async () => {
    const { text } = mount(() => data({ items: [hit("m1", "a"), hit("m2", "b")] }))
    await settle()
    expect(text("#summary .tile.unread .count")).toBe("2")
  })
})
