import { describe, expect, it } from "vitest"

import { approvalsOfInbox, inboxUnavailable, readInbox } from "../index.js"

// A body as `GET /approvals/inbox` serves it (every value invented).
const body = {
  items: [
    {
      source: "approval", id: "apr_1", reason: "agent-rule", state: "pending", openedAt: "2026-12-24T10:00:00.000Z",
      answer: { method: "POST", path: "/approvals/apr_1/decision" }, decidedBy: "owner",
      approval: { id: "apr_1", title: "Send the invoice", requestedAt: "2026-12-24T10:00:00.000Z", view: { category: "send", state: "pending", control: "owner", reason: "agent-rule", source: { type: "app", id: "crm", verified: true } } },
    },
    {
      source: "harness-permission", id: "perm_1", sessionId: "sess_1", reason: "harness-prompt", state: "pending", openedAt: "2026-12-24T10:01:00.000Z",
      answer: { method: "POST", path: "/permissions/perm_1" },
      permission: { toolName: "Bash", text: "Allow Bash?", options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { name: "no id" }], moreOptions: 2, input: { command: "ls" } },
    },
    {
      source: "question", id: "perm_2", sessionId: "sess_1", reason: "agent-question", state: "pending", openedAt: "2026-12-24T10:02:00.000Z",
      answer: { method: "POST", path: "/permissions/perm_2" },
      permission: { options: [], question: { prompt: "Which one?", choices: [{ optionId: "a", label: "A" }] } },
    },
  ],
  history: "approvals-only",
  limit: 50,
  nextCursor: "abc",
}

describe("readInbox", () => {
  it("reads every source, keeps the answer route the daemon named, and shows an approval as the list component takes it", () => {
    const page = readInbox(body)
    expect(page.items.map(i => [i.source, i.id])).toEqual([["approval", "apr_1"], ["harness-permission", "perm_1"], ["question", "perm_2"]])
    expect(page).toMatchObject({ history: "approvals-only", limit: 50, nextCursor: "abc" })
    expect(page.items[0]).toMatchObject({ reason: "agent-rule", decidedBy: "owner", answer: { method: "POST", path: "/approvals/apr_1/decision" } })
    const approvals = approvalsOfInbox(page)
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({ id: "apr_1", category: "send", state: "pending", source: { type: "app", id: "crm", verified: true } })
  })

  it("reads a held prompt's options by their id, drops an option without one, and carries the count the daemon left out", () => {
    const tool = readInbox(body).items[1]!
    expect(tool.sessionId).toBe("sess_1")
    expect(tool.prompt).toMatchObject({ toolName: "Bash", text: "Allow Bash?", options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }], moreOptions: 2, input: { command: "ls" } })
    expect(readInbox(body).items[2]!.prompt?.question).toMatchObject({ prompt: "Which one?" })
  })

  it("keeps an entry of a source it does not know, and an entry with no reason reads as having none", () => {
    const page = readInbox({ items: [{ source: "future-source", id: "x_1", state: "pending" }] })
    expect(page.items).toEqual([{ source: "future-source", id: "x_1", state: "pending" }])
    expect(page.items[0]!.reason).toBeUndefined()
  })

  it("never throws, and drops only what has no id or no source", () => {
    for (const bad of [undefined, null, 3, "x", [], {}, { items: "x" }, { items: [null, 3, "x", [], {}, { id: "a" }, { source: "approval" }] }]) {
      expect(readInbox(bad).items).toEqual([])
    }
    const page = readInbox({ items: [{ source: "approval", id: "a1", answer: { method: "POST" }, approval: "not a record" }, { source: "question", id: "q1", permission: 5 }] })
    expect(page.items.map(i => i.id)).toEqual(["a1", "q1"])
    expect(page.items[0]!.answer).toBeUndefined()
    expect(page.items[0]!.approval).toBeUndefined()
    expect(page.items[1]!.prompt).toBeUndefined()
  })

  it("reads an empty page", () => {
    expect(readInbox({ items: [], history: "approvals-only", limit: 50 })).toEqual({ items: [], history: "approvals-only", limit: 50 })
  })
})

describe("inboxUnavailable", () => {
  it("tells a daemon too old to have the list from a refusal and from any other failure", () => {
    expect([404, 403, 500, 0].map(inboxUnavailable)).toEqual(["too-old", "forbidden", "error", "error"])
  })
})
