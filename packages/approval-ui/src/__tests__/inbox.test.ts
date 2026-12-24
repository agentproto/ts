import { describe, expect, it } from "vitest"

import { approvalsOfInbox, inboxUnavailable, readInbox } from "../index.js"
import { REAL_INBOX } from "./fixtures-inbox.js"

const real = readInbox(REAL_INBOX)
const byId = (id: string) => real.items.find(i => i.id === id)!

describe("readInbox on what the daemon really serves", () => {
  it("reads every entry, each with the answer route the daemon named, and nothing is flagged", () => {
    expect(real.items.map(i => [i.source, i.id.slice(0, 6)])).toEqual([["question", "perm_q"], ["harness-permission", "perm_t"], ["approval", "apr_f2"], ["approval", "apr_36"]])
    expect(real.malformed).toBeUndefined()
    expect(real.unreadable).toBeUndefined()
    expect(real).toMatchObject({ history: expect.any(String), limit: expect.any(Number) })
    expect(byId("perm_q").answer).toEqual({ method: "POST", path: "/permissions/perm_q" })
  })

  it("reads a pending approval with no decidedBy, and a delegate's decision with its operator and channel and no answer", () => {
    const pending = real.items[2]!
    expect(pending.state).toBe("pending")
    expect(pending.decidedBy).toBeUndefined()
    expect(pending.answer?.path).toBe(`/approvals/${pending.id}/decision`)
    const decided = real.items[3]!
    expect(decided.decidedBy).toEqual({ kind: "delegate", operator: "operator:editor", channel: "delegate" })
    expect(decided.answer).toBeUndefined()
    expect(approvalsOfInbox(real)).toHaveLength(2)
  })

  it("keeps a question as the daemon bounded it: choices, more, free text and fields", () => {
    const q = byId("perm_q").prompt?.question as Record<string, unknown>
    expect(q).toMatchObject({ prompt: "Which one?", more: 3, allowFreeText: true, freeTextOptionId: "free" })
    expect(q.choices).toHaveLength(50)
    expect(q.fields).toHaveLength(1)
    expect(byId("perm_q").prompt?.options).toEqual([{ optionId: "allow", name: "Allow once", kind: "allow_once" }])
    expect(byId("perm_q").prompt?.moreOptions).toBeUndefined()
  })

  it("reads a held tool prompt by its option ids", () => {
    expect(byId("perm_tool").prompt).toMatchObject({ text: "Allow Bash?", input: { command: "ls" }, options: [{ optionId: "allow" }] })
  })
})

describe("readInbox on a body it cannot trust", () => {
  it("never throws, and a body that is not a list is malformed, never an empty list", () => {
    for (const bad of [undefined, null, 3, "x", [], {}, { items: "x" }, { items: {} }]) {
      expect(readInbox(bad)).toEqual({ items: [], malformed: true })
    }
  })

  it("an empty list is an empty list, not malformed", () => {
    expect(readInbox({ items: [], history: "approvals-only", limit: 50 })).toEqual({ items: [], history: "approvals-only", limit: 50 })
  })

  it("counts the entries it dropped, and keeps the rest", () => {
    const page = readInbox({ items: [null, 3, "x", [], {}, { id: "a" }, { source: "approval" }, { source: "approval", id: "ok" }] })
    expect(page.items.map(i => i.id)).toEqual(["ok"])
    expect(page.unreadable).toBe(7)
    expect(page.malformed).toBeUndefined()
  })

  it("adds the options it could not read to those the daemon left out, and says nothing when all read", () => {
    const entry = (permission: unknown) => readInbox({ items: [{ source: "harness-permission", id: "p1", permission }] }).items[0]!.prompt
    expect(entry({ options: [{ optionId: "a" }, { name: "no id" }, null, { optionId: "" }], moreOptions: 2 })).toMatchObject({ options: [{ optionId: "a" }], moreOptions: 5 })
    expect(entry({ options: [{ name: "no id" }] })?.moreOptions).toBe(1)
    expect(entry({ options: [{ optionId: "a" }] })?.moreOptions).toBeUndefined()
    expect(entry({ options: [{ optionId: "a" }], moreOptions: 2 })?.moreOptions).toBe(2)
  })

  it("reads decidedBy as an object with a required kind; anything else is absent", () => {
    const by = (decidedBy: unknown) => readInbox({ items: [{ source: "approval", id: "a1", decidedBy }] }).items[0]!.decidedBy
    expect(by({ kind: "later-kind" })).toEqual({ kind: "later-kind" })
    for (const bad of ["owner", 3, null, {}, { kind: "" }, { kind: 3 }, []]) expect(by(bad)).toBeUndefined()
    expect(by({ kind: "owner", operator: 3, channel: "web" })).toEqual({ kind: "owner", channel: "web" })
  })

  it("keeps an entry whose content is unreadable, flagged, and does not count it as missing from the list", () => {
    const page = readInbox({ items: [
      { source: "approval", id: "a1", approval: "no" },
      { source: "harness-permission", id: "p1", permission: 5 },
      { source: "question", id: "q1" },
      { source: "approval", id: "a2", approval: { id: "a2", title: "T", requestedAt: "2026-12-24T10:00:00.000Z", view: { category: "send", state: "pending" } } },
    ] })
    expect(page.items.map(i => [i.id, i.unreadableContent])).toEqual([["a1", true], ["p1", true], ["q1", true], ["a2", undefined]])
    expect(page.unreadable).toBeUndefined()
    expect(approvalsOfInbox(page).map(a => a.id)).toEqual(["a2"])
    expect(readInbox(REAL_INBOX).items.some(i => i.unreadableContent)).toBe(false)
  })

  it("reads a held prompt for a harness permission and a question only: an unknown source gets none, and none is made up", () => {
    const page = readInbox({ items: [{ source: "future-source", id: "x_1", state: "pending", reason: "r", permission: { text: "Allow?", options: [{ optionId: "a" }] } }] })
    expect(page.items[0]).toEqual({ source: "future-source", id: "x_1", state: "pending", reason: "r" })
    expect(page.items[0]!.prompt).toBeUndefined()
    expect(page.items[0]!.unreadableContent).toBeUndefined()
  })

  it("keeps an entry of a source it does not know, and tolerates malformed members", () => {
    expect(readInbox({ items: [{ source: "future-source", id: "x_1", state: "pending" }] }).items).toEqual([{ source: "future-source", id: "x_1", state: "pending" }])
    const page = readInbox({ items: [{ source: "approval", id: "a1", answer: { method: "POST" }, approval: "no" }, { source: "question", id: "q1", permission: 5 }] })
    expect(page.items.map(i => i.id)).toEqual(["a1", "q1"])
    expect(page.items[0]!.answer).toBeUndefined()
    expect(page.items[1]!.prompt).toBeUndefined()
    expect(page.unreadable).toBeUndefined()
  })
})

describe("inboxUnavailable", () => {
  it("tells a daemon too old to have the list from a refusal and from any other failure", () => {
    expect([404, 403, 500, 0].map(inboxUnavailable)).toEqual(["too-old", "forbidden", "error", "error"])
  })
})

describe("a request of another isolated app, listed with its content withheld", () => {
  const body = {
    items: [{
      source: "approval", id: "apr_w1", reason: "app-request", state: "pending", openedAt: "2026-12-24T10:00:00.000Z",
      answer: { method: "POST", path: "/approvals/apr_w1/decision" },
      approval: { id: "apr_w1", status: "pending", kind: "k", appId: "@acme/desk", requestedAt: "2026-12-24T10:00:00.000Z", withheld: "app_isolated", view: { state: "pending", reason: "app-request" } },
    }],
    history: "approvals-only", limit: 50,
  }
  it("keeps the marker and the app, so a page can say the content is in the app, and does not flag it unreadable", () => {
    const page = readInbox(body)
    const item = page.items[0]!
    expect(item.approval).toMatchObject({ id: "apr_w1", withheld: "app_isolated", appId: "@acme/desk", title: "" })
    expect(item.unreadableContent).toBeUndefined()
    expect(approvalsOfInbox(page).map(a => a.withheld)).toEqual(["app_isolated"])
  })
  it("reads the same through the entry without React", async () => {
    const read = await import("../read-entry.js")
    expect(read.readInbox(body).items[0]!.approval?.withheld).toBe("app_isolated")
    expect(Object.keys(read)).not.toContain("ApprovalCard")
  })
})
