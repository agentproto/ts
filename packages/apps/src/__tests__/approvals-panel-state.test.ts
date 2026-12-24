import { describe, expect, it } from "vitest"
import type { InboxEntry } from "@agentproto/approval-ui/read"
import { createStore } from "../approvals/ui/state.js"

const entry = (id: string, source = "approval"): InboxEntry => ({ source, id, state: "pending" })
const ok = (ids: string[], next?: string, source = "approval") => ({ ok: true as const, items: ids.map(i => entry(i, source)), ...(next ? { next } : {}) })

describe("the approvals panel's readings", () => {
  it("a list that is cut says so: the Questions tab is never 'empty' while a page remains, and a complete list says it once", () => {
    const s = createStore()
    const a = s.start("waiting", false)!
    s.finish("waiting", a.token, false, ok(["a1", "a2"], "cur1"))
    const questions = s.view("questions")
    expect(questions.rows).toEqual([])
    expect(questions.empty).toBe(false)
    expect(questions.more).toBe(true)
    const b = s.start("waiting", true)!
    expect(b.cursor).toBe("cur1")
    s.finish("waiting", b.token, true, ok(["q1"], undefined, "question"))
    expect(s.view("questions").rows.map(e => e.id)).toEqual(["q1"])
    expect(s.view("questions").more).toBe(false)
    const c = s.start("waiting", false)!
    s.finish("waiting", c.token, false, ok(["a1"]))
    expect(s.view("questions")).toMatchObject({ rows: [], empty: true, more: false })
  })
  it("nothing is 'empty' before the first reading or after a failed one", () => {
    const s = createStore()
    expect(s.view("pending").empty).toBe(false)
    const a = s.start("waiting", false)!
    s.finish("waiting", a.token, false, { ok: false, problem: "down" })
    expect(s.view("pending")).toMatchObject({ empty: false, problem: "down", rows: [] })
  })
  it("two clicks on 'Load more' read the next page once, and the button is disabled while it reads", () => {
    const s = createStore()
    const a = s.start("history", false)!
    s.finish("history", a.token, false, ok(["h1", "h2"], "c1"))
    const first = s.start("history", true)
    expect(first).toBeDefined()
    expect(s.view("history").moreDisabled).toBe(true)
    expect(s.start("history", true)).toBeUndefined()
    s.finish("history", first!.token, true, ok(["h3"], undefined))
    expect(s.view("history").rows.map(e => e.id)).toEqual(["h1", "h2", "h3"])
    expect(s.start("history", true)).toBeUndefined()
  })
  it("an answer that was overtaken is dropped: no page twice, and no error from another reading", () => {
    const s = createStore()
    const a = s.start("history", false)!
    s.finish("history", a.token, false, ok(["h1"], "c1"))
    const slowMore = s.start("history", true)!
    const refresh = s.start("history", false)!
    expect(s.finish("history", refresh.token, false, ok(["h9"], "c9"))).toBe(true)
    expect(s.finish("history", slowMore.token, true, ok(["h2"]))).toBe(false)
    expect(s.finish("history", slowMore.token, true, { ok: false, problem: "late" })).toBe(false)
    expect(s.view("history")).toMatchObject({ rows: [{ id: "h9" }], more: true })
    expect(s.view("history").problem).toBeUndefined()
    expect(s.view("history").moreProblem).toBeUndefined()
  })
  it("a late answer of one source never touches the other's rows or error", () => {
    const s = createStore()
    const w = s.start("waiting", false)!
    const h = s.start("history", false)!
    s.finish("history", h.token, false, { ok: false, problem: "history down" })
    expect(s.view("pending").problem).toBeUndefined()
    s.finish("waiting", w.token, false, ok(["a1"]))
    expect(s.view("history").problem).toBe("history down")
    expect(s.view("pending").rows.map(e => e.id)).toEqual(["a1"])
  })
  it("a failed 'Load more' keeps the rows read and shows its error beside them; a refresh failure keeps them too, marked out of date", () => {
    const s = createStore()
    const a = s.start("history", false)!
    s.finish("history", a.token, false, ok(["h1"], "c1"))
    const more = s.start("history", true)!
    s.finish("history", more.token, true, { ok: false, problem: "HTTP 500" })
    expect(s.view("history")).toMatchObject({ rows: [{ id: "h1" }], more: true, moreDisabled: false, moreProblem: "HTTP 500" })
    expect(s.view("history").problem).toBeUndefined()
    const r = s.start("history", false)!
    s.finish("history", r.token, false, { ok: false, problem: "offline" })
    expect(s.view("history")).toMatchObject({ rows: [{ id: "h1" }], problem: "offline", stale: true })
  })
  it("a timed refresh waits once more than the first page was read, so it never drops the pages", () => {
    const s = createStore()
    const a = s.start("waiting", false)!
    s.finish("waiting", a.token, false, ok(["a1"], "c1"))
    expect(s.mayAutoRefresh("waiting")).toBe(true)
    const m = s.start("waiting", true)!
    s.finish("waiting", m.token, true, ok(["a2"]))
    expect(s.mayAutoRefresh("waiting")).toBe(false)
    const r = s.start("waiting", false)!
    s.finish("waiting", r.token, false, ok(["a1"]))
    expect(s.mayAutoRefresh("waiting")).toBe(true)
  })
  it("a timed refresh never overtakes a reading in progress, so a 'Load more' in flight keeps its page", () => {
    const s = createStore()
    const a = s.start("waiting", false)!
    expect(s.mayAutoRefresh("waiting")).toBe(false)
    s.finish("waiting", a.token, false, ok(["a1"], "c1"))
    expect(s.mayAutoRefresh("waiting")).toBe(true)
    const more = s.start("waiting", true)!
    expect(s.mayAutoRefresh("waiting")).toBe(false)
    expect(s.finish("waiting", more.token, true, ok(["a2"]))).toBe(true)
    expect(s.view("pending").rows.map(e => e.id)).toEqual(["a1", "a2"])
  })
  it("a tab opened again reads its first page again only while it holds a single page", () => {
    const s = createStore()
    const a = s.start("history", false)!
    s.finish("history", a.token, false, ok(["h1"], "c1"))
    expect(s.mayAutoRefresh("history")).toBe(true)
    const m = s.start("history", true)!
    s.finish("history", m.token, true, ok(["h2"], "c2"))
    expect(s.mayAutoRefresh("history")).toBe(false)
  })
  it("each source keeps the time of its own reading", () => {
    const s = createStore()
    const w = s.start("waiting", false)!
    s.finish("waiting", w.token, false, { ...ok(["a1"]), at: "10:00:00" })
    const h = s.start("history", false)!
    s.finish("history", h.token, false, { ...ok(["h1"]), at: "10:05:00" })
    expect(s.view("pending").updatedAt).toBe("10:00:00")
    expect(s.view("history").updatedAt).toBe("10:05:00")
    const w2 = s.start("waiting", false)!
    s.finish("waiting", w2.token, false, { ...ok(["a1"]), at: "10:10:00" })
    expect(s.view("history").updatedAt).toBe("10:05:00")
  })
  it("entries the daemon listed but this page could not read are counted, and the list is then never empty", () => {
    const s = createStore()
    const a = s.start("waiting", false)!
    s.finish("waiting", a.token, false, { ...ok([]), unreadable: 2 })
    expect(s.view("pending")).toMatchObject({ rows: [], empty: false, unreadable: 2 })
    const b = s.start("waiting", false)!
    s.finish("waiting", b.token, false, ok([]))
    expect(s.view("pending")).toMatchObject({ empty: true, unreadable: 0 })
  })
  it("the count of unreadable entries adds up over the pages and starts again on a refresh", () => {
    const s = createStore()
    const a = s.start("history", false)!
    s.finish("history", a.token, false, { ...ok(["h1"], "c1"), unreadable: 1 })
    const m = s.start("history", true)!
    s.finish("history", m.token, true, { ...ok(["h2"]), unreadable: 2 })
    expect(s.view("history").unreadable).toBe(3)
    const r = s.start("history", false)!
    s.finish("history", r.token, false, ok(["h1"]))
    expect(s.view("history").unreadable).toBe(0)
  })
})
