import { describe, expect, it } from "vitest"
import { readInbox } from "@agentproto/approval-ui/read"
import { unreadableText, decidedByText, entriesOf, esc, problemText, renderEntry, renderList, titleOf, whereOf } from "../approvals/ui/render.js"

const withheldBody = {
  items: [{
    source: "approval", id: "apr_w1", reason: "app-request", state: "pending", openedAt: "2026-12-24T10:00:00.000Z",
    answer: { method: "POST", path: "/approvals/apr_w1/decision" },
    approval: { id: "apr_w1", status: "pending", kind: "k", appId: "@acme/desk", requestedAt: "2026-12-24T10:00:00.000Z", withheld: "app_isolated", view: { state: "pending" } },
  }],
}
const body = {
  items: [
    { source: "approval", id: "apr_1", reason: "agent-request", state: "pending", openedAt: "2026-12-24T09:00:00.000Z", approval: { id: "apr_1", title: "Send <b>the</b> invoice", status: "pending", view: { state: "pending", reason: "agent-request" } } },
    { source: "harness-permission", id: "perm_1", reason: "harness-prompt", state: "pending", openedAt: "2026-12-24T09:30:00.000Z", sessionId: "sess_9", permission: { title: "Allow Bash?", options: [{ optionId: "allow", name: "Allow once" }] } },
    { source: "question", id: "perm_2", reason: "agent-question", state: "pending", openedAt: "2026-12-24T09:40:00.000Z", sessionId: "sess_9", permission: { text: "Which branch?", options: [] } },
    { source: "approval", id: "apr_2", reason: "agent-request", state: "denied", openedAt: "2026-12-24T08:00:00.000Z", decidedBy: { kind: "owner", channel: "telegram" }, approval: { id: "apr_2", title: "Old one", status: "denied", view: { state: "denied" } } },
  ],
}

describe("the approvals panel render", () => {
  it("a request of another isolated app says its content is in the app: never an empty title, and no content", () => {
    const [e] = readInbox(withheldBody).items
    expect(titleOf(e!)).toMatch(/open it in the app/)
    const html = renderEntry(e!, "pending")
    expect(html).toContain("@acme/desk")
    expect(html).toContain('class="entry withheld"')
    expect(html).not.toMatch(/<h3><\/h3>/)
  })
  it("every entry carries why, since when, and where to answer; a held prompt points to its session; none has a button or a link", () => {
    const page = readInbox(body)
    const html = renderList(entriesOf(page, "pending"), "pending")
    for (const label of ["Why", "Opened", "Where to answer"]) expect(html).toContain(`<dt>${label}</dt>`)
    expect(html).toContain("In the session sess_9.")
    expect(html).toContain("This panel does not decide.")
    expect(html).toContain("a message, or its View page")
    expect(html).not.toMatch(/<button|<a |href=|onclick/i)
  })
  it("the questions tab holds the questions only, the waiting tab everything else that waits", () => {
    const page = readInbox(body)
    expect(entriesOf(page, "questions").map(e => e.id)).toEqual(["perm_2"])
    expect(entriesOf(page, "pending").map(e => e.id)).toEqual(["apr_1", "perm_1", "apr_2"])
  })
  it("text from outside is escaped, and a decided request says who decided and that it is answered", () => {
    const page = readInbox(body)
    const [first, , , decided] = page.items
    expect(renderEntry(first!, "pending")).not.toContain("<b>")
    expect(esc('<a href="x">')).toBe("&lt;a href=&quot;x&quot;&gt;")
    expect(decidedByText(decided!)).toBe("the owner (telegram)")
    expect(whereOf(decided!)).toBe("Nothing left to answer.")
    // Only what still waits has somewhere to be answered; an expired or cancelled request has none, and nothing says it was "answered".
    for (const state of ["denied", "expired", "cancelled", "granted"]) {
      const html = renderEntry({ ...decided!, state }, "history")
      expect(html, state).not.toContain("Where to answer")
      expect(html, state).not.toMatch(/Already answered/)
    }
    expect(renderEntry(first!, "pending")).not.toMatch(/Telegram/)
  })
  it("a failure is never an empty list: an old daemon, a refusal and a network error each have their own words", () => {
    expect(problemText("too-old")).toMatch(/too old/)
    expect(problemText("forbidden")).toMatch(/localhost/)
    expect(problemText("error", 500)).toMatch(/HTTP 500/)
    expect(renderList([], "pending")).toContain("Nothing is waiting.")
    expect(unreadableText(1)).toBe("1 entry could not be read and is not shown.")
    expect(unreadableText(3)).toBe("3 entries could not be read and are not shown.")
  })
})
