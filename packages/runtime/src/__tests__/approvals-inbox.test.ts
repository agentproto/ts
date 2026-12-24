/**
 * `GET /approvals/inbox`: one read-only list of what waits (approvals, held harness prompts, questions).
 * Real engine and handler; the held prompts and their links are stand-ins. Every token here is invented.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import type { IncomingMessage, ServerResponse } from "node:http"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { handleApprovals, type ApprovalsHttpAuth } from "../approvals/http.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { decidedByOf } from "../approvals/inbox/decided-by.js"
import { buildInbox, INBOX_ID_MAX, type InboxSources } from "../approvals/inbox/inbox.js"
import { inboxAuthOf } from "../approvals/inbox/route.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import type { PendingPermission } from "../sessions/types.js"
import type { AppLinkApprovalRequest } from "../apps/link-gate.js"
import type { ApprovalRecord } from "../approvals/types.js"

const TOKEN = "sk-live-0123456789abcdef"
const ORIGIN = "https://ui.example"
const isOwner = (_c: string, actor: string | undefined): boolean => actor === "owner"

let home: string
let engine: ApprovalsEngine
let held: PendingPermission[]
let links: Record<string, string[]>
let beforeRead: (() => void) | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-inbox-"))
  engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: ["web_click", "telegram"], owner: { channels: ["telegram"], isOwner } })
  held = []
  links = {}
  beforeRead = undefined
})
afterEach(() => {
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
})

const sources = (): InboxSources => ({
  permissions: () => {
    const out = held.map(p => ({ ...p }))
    beforeRead?.()
    return out
  },
  linkedApprovalIds: s => links[s.id] ?? [],
})
const auth = (over: Partial<ApprovalsHttpAuth> = {}): ApprovalsHttpAuth => ({ token: "t", webOrigins: [ORIGIN], inbox: sources(), ...over })

async function get(url: string, headers: Record<string, string> = {}, a: ApprovalsHttpAuth = auth()) {
  const req = Readable.from([]) as unknown as IncomingMessage
  Object.assign(req, { method: "GET", url, headers, socket: { remoteAddress: "127.0.0.1" } })
  const out: { status?: number; headers?: Record<string, unknown>; body?: string } = {}
  const res = {
    writeHead(status: number, h?: Record<string, unknown>) {
      out.status = status
      out.headers = h
      return res
    },
    setHeader() {},
    getHeader: () => undefined,
    end(text?: string) {
      out.body = text
    },
  }
  await handleApprovals(req, res as unknown as ServerResponse, url.split("?")[0]!, engine, a)
  return { status: out.status, headers: out.headers, json: (out.body ? JSON.parse(out.body) : undefined) as Record<string, any> }
}

const open = (title = "Send the invoice") => engine.request({ kind: "send", title, preview: { to: "a@b.invalid" }, payload: { n: Math.random() } }, { operator: true })
const prompt = (id: string, over: Partial<PendingPermission> = {}): PendingPermission => ({
  id,
  sessionId: "sess_1",
  toolCallId: id,
  text: "Allow Bash?",
  options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
  requestedAt: new Date(Date.now() - 1000).toISOString(),
  ...over,
})

describe("shape and order", () => {
  it("lists a request, a held prompt and a question, each with why, state, when and its answer route; oldest first", async () => {
    const a = open()
    held = [
      prompt("perm_b", { requestedAt: new Date(Date.now() + 5000).toISOString() }),
      prompt("perm_q", { request: "question", question: { prompt: "Which one?", fields: [] } as never, requestedAt: new Date(Date.now() + 9000).toISOString() }),
    ]
    const r = await get("/approvals/inbox")
    expect(r.status).toBe(200)
    expect(r.json.history).toBe("approvals-only")
    const items = r.json.items as any[]
    expect(items.map(i => [i.source, i.id])).toEqual([["approval", a.id], ["harness-permission", "perm_b"], ["question", "perm_q"]])
    expect(items[0]).toMatchObject({ reason: "unknown", state: "pending", openedAt: a.requestedAt, answer: { method: "POST", path: `/approvals/${a.id}/decision` } })
    expect(items[1]).toMatchObject({ reason: "harness-prompt", state: "pending", sessionId: "sess_1", answer: { method: "POST", path: "/permissions/perm_b" } })
    expect(items[2]).toMatchObject({ reason: "agent-question", answer: { path: "/permissions/perm_q" } })
    const plain = await get("/approvals")
    expect(items[0].approval).toEqual((plain.json.approvals as any[]).find(x => x.id === a.id))
  })

  it("answers with the same ETag while nothing changes", async () => {
    open()
    held = [prompt("perm_1")]
    const one = await get("/approvals/inbox")
    const two = await get("/approvals/inbox")
    expect(one.headers?.etag).toBeDefined()
    expect(two.headers?.etag).toBe(one.headers?.etag)
  })
})

describe("a held prompt and the request opened for it", () => {
  it("shows one entry when the daemon's link names an open request, and says which prompt it answers", async () => {
    const a = open()
    held = [prompt("perm_1")]
    links = { perm_1: [a.id] }
    const items = (await get("/approvals/inbox")).json.items as any[]
    expect(items.map(i => i.source)).toEqual(["approval"])
    expect(items[0].answersPermission).toBe("perm_1")
  })

  it("shows both when the link is missing", async () => {
    const a = open()
    held = [prompt("perm_1")]
    const items = (await get("/approvals/inbox")).json.items as any[]
    expect(items.map(i => i.id).sort()).toEqual([a.id, "perm_1"].sort())
    expect(items.find(i => i.source === "approval")).not.toHaveProperty("answersPermission")
  })

  it("shows both when the link names a request that is not waiting any more", async () => {
    const a = open()
    await engine.decideByChannel(a.id, "deny", "web_click", { ipAddress: "x", userAgent: "y" })
    held = [prompt("perm_1")]
    links = { perm_1: [a.id] }
    const items = (await get("/approvals/inbox")).json.items as any[]
    expect(items.map(i => i.id)).toEqual(["perm_1"])
  })

  it("keeps what was waiting when the request is decided between the two reads", async () => {
    const a = open()
    held = [prompt("perm_1")]
    links = { perm_1: [a.id] }
    beforeRead = () => void engine.decideByChannel(a.id, "deny", "web_click", { ipAddress: "x", userAgent: "y" })
    const items = (await get("/approvals/inbox")).json.items as any[]
    expect(items.map(i => i.id)).toEqual(["perm_1"])
  })
})

describe("what a person reads is masked", () => {
  it("masks the input, text, option names and question of a held prompt, and never gives the raw input", async () => {
    held = [
      prompt("perm_1", {
        text: `Allow curl with ${TOKEN}?`,
        options: [{ optionId: "allow", name: `Allow ${TOKEN}` }],
        rawInput: { command: `curl -H "Authorization: Bearer abcdefghijklmnopqrst" ${TOKEN}`, apiKey: "plain-value", nested: { note: `see ${TOKEN}` } },
      }),
      prompt("perm_q", { request: "question", question: { prompt: `Use ${TOKEN}?`, fields: [{ id: "a", label: `key ${TOKEN}` }] } as never }),
    ]
    const body = JSON.stringify((await get("/approvals/inbox")).json)
    expect(body).not.toContain(TOKEN)
    expect(body).not.toContain("abcdefghijklmnopqrst")
    expect(body).not.toContain("plain-value")
    expect(body).toContain("[redacted]")
    expect(body).not.toContain("rawInput")
  })
})

describe("a question and a deep input", () => {
  it("never carries a secret, however deep: past the limit an object or array reads [nested], and a text is masked at every level", async () => {
    let deep: unknown = { text: `deep ${TOKEN}`, list: [`also ${TOKEN}`] }
    for (let i = 0; i < 20; i++) deep = { next: deep, note: `level ${i} ${TOKEN}` }
    held = [prompt("perm_1", { rawInput: deep })]
    const body = JSON.stringify((await get("/approvals/inbox")).json)
    expect(body).not.toContain(TOKEN)
    expect(body).toContain("[nested]")
    expect(body).toContain("level 19 [redacted]")
  })

  it("shows only the parts of a question the protocol names: an extra property is left out, whatever its name", async () => {
    held = [prompt("perm_q", { request: "question", question: { prompt: "Which?", choices: [{ optionId: "a", label: "A", description: "first" }], allowFreeText: false, apiKey: "plain-value", authorization: "plain-value", extra: { next: `x ${TOKEN}` }, fields: [{ id: "f", input: "text", prompt: "Name?", secretNote: "plain-value" }] } as never })]
    const q = ((await get("/approvals/inbox")).json.items as any[])[0].permission.question
    expect(Object.keys(q).sort()).toEqual(["allowFreeText", "choices", "fields", "prompt"])
    expect(q.choices).toEqual([{ optionId: "a", label: "A", description: "first" }])
    expect(q.fields).toEqual([{ id: "f", input: "text", prompt: "Name?" }])
    expect(JSON.stringify(q)).not.toContain("plain-value")
  })

  it("gives back, as they are, the identifiers an answer is made with", async () => {
    const odd = `opt-${TOKEN}`
    held = [prompt("perm_q", { request: "question", question: { prompt: "Which?", choices: [{ optionId: odd, label: "A" }], allowFreeText: true, freeTextOptionId: `free-${TOKEN}` } as never })]
    const q = ((await get("/approvals/inbox")).json.items as any[]).find(i => i.id === "perm_q").permission.question
    expect(q.choices[0].optionId).toBe(odd)
    expect(q.freeTextOptionId).toBe(`free-${TOKEN}`)
  })

  it("gives back as they are the ids of fields and of their choices, and the recommended value; texts stay masked", async () => {
    const f = { id: `f-${TOKEN}`, input: "select", prompt: `Pick ${TOKEN}`, recommended: `v-${TOKEN}`, choices: [{ value: `v-${TOKEN}`, label: `L ${TOKEN}`, description: `D ${TOKEN}`, preview: `P ${TOKEN}` }] }
    held = [prompt("perm_q", { request: "question", question: { prompt: "?", choices: [], allowFreeText: false, fields: [f] } as never })]
    const field = ((await get("/approvals/inbox")).json.items as any[]).find(i => i.id === "perm_q").permission.question.fields[0]
    expect(field.id).toBe(`f-${TOKEN}`)
    expect(field.choices[0].value).toBe(`v-${TOKEN}`)
    expect(field.recommended).toBe(`v-${TOKEN}`)
    expect(field.prompt).not.toContain(TOKEN)
    for (const k of ["label", "description", "preview"]) expect(field.choices[0][k]).not.toContain(TOKEN)
  })

  it("never shows an identifier cut: a choice or a field whose id is too long is left out and counted in more", async () => {
    const longId = "x".repeat(INBOX_ID_MAX + 1)
    const okId = "y".repeat(INBOX_ID_MAX)
    const question = { prompt: "?", allowFreeText: true, freeTextOptionId: longId, choices: [{ optionId: longId, label: "A" }, { optionId: okId, label: "B" }], fields: [{ id: longId, input: "text" }, { id: "g", input: "select", choices: [{ value: longId, label: "C" }, { value: "v", label: "D" }] }] }
    held = [prompt("perm_q", { request: "question", question: question as never })]
    const q = ((await get("/approvals/inbox")).json.items as any[]).find(i => i.id === "perm_q").permission.question
    expect(q.choices).toEqual([{ optionId: okId, label: "B" }])
    expect(q.more).toBe(1)
    expect(q.freeTextOptionId).toBeUndefined()
    expect(q.fields).toHaveLength(1)
    expect(q.fields[0].id).toBe("g")
    expect(q.fields[0].choices).toEqual([{ value: "v", label: "D" }])
    expect(q.fields[0].more).toBe(1)
    expect(q.moreFields).toBe(1)
    expect(JSON.stringify(q)).not.toContain(longId)
  })

  it("never shows an identifier of a held prompt cut: an option with a too long id is left out and counted, a too long approve or reject id is left out alone", async () => {
    const longId = "x".repeat(INBOX_ID_MAX + 1)
    const okId = "y".repeat(INBOX_ID_MAX)
    held = [
      prompt("perm_o", { options: [{ optionId: longId, name: "A", kind: "allow_once" }, { optionId: okId, name: "B", kind: "reject_once" }] }),
      prompt("perm_p", { request: "plan-approval", planApproval: { plan: "Go", approveOptionId: longId, rejectOptionId: okId } as never }),
    ]
    const items = (await get("/approvals/inbox")).json.items as any[]
    const o = items.find(i => i.id === "perm_o").permission
    expect(o.options).toEqual([{ optionId: okId, name: "B", kind: "reject_once" }])
    expect(o.moreOptions).toBe(1)
    expect(items.find(i => i.id === "perm_p").permission.planApproval).toEqual({ plan: "Go", rejectOptionId: okId })
    expect(JSON.stringify(items)).not.toContain(longId)
  })

  it("masks the tool name and the kind of an option as texts, and leaves the usual ones as they are", async () => {
    held = [
      prompt("perm_t", { resolvedToolName: `tool-${TOKEN}`, options: [{ optionId: "a", kind: `kind-${TOKEN}` as never }, { optionId: "b", kind: "allow_always" }] }),
      prompt("perm_u", { resolvedToolName: "mcp__files__read" }),
    ]
    const items = (await get("/approvals/inbox")).json.items as any[]
    const t = items.find(i => i.id === "perm_t").permission
    expect(t.toolName).not.toContain(TOKEN)
    expect(t.options[0].kind).not.toContain(TOKEN)
    expect(t.options[1].kind).toBe("allow_always")
    expect(items.find(i => i.id === "perm_u").permission.toolName).toBe("mcp__files__read")
  })

  it("keeps a long question readable: a text of a few thousand characters is whole, a longer one is cut and says how long it was", async () => {
    const long = (n: number) => "word ".repeat(n / 5)
    held = [prompt("perm_q", { request: "question", question: { prompt: long(3000), choices: [{ optionId: "a", label: long(2000) }], allowFreeText: false } as never }), prompt("perm_r", { request: "question", question: { prompt: long(10_000), choices: [], allowFreeText: false } as never })]
    const items = (await get("/approvals/inbox")).json.items as any[]
    const whole = items.find(i => i.id === "perm_q").permission.question
    expect(whole.prompt).toBe(long(3000))
    expect(whole.choices[0].label).toBe(long(2000))
    const cut = items.find(i => i.id === "perm_r").permission.question.prompt as string
    expect(cut.length).toBeLessThan(4_100)
    expect(cut.endsWith("... (10000 chars)")).toBe(true)
  })

  it("bounds the width of a question and of an input, and hides a secret in a name", async () => {
    const choices = Array.from({ length: 80 }, (_, i) => ({ optionId: `o${i}`, label: `L${i}` }))
    const input = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [i === 3 ? `key-${TOKEN}` : `k${i}`, "v"]))
    held = [prompt("perm_q", { request: "question", question: { prompt: "?", choices, allowFreeText: false } as never, rawInput: input, options: choices.map(c => ({ optionId: c.optionId, name: c.label })) })]
    const p = ((await get("/approvals/inbox")).json.items as any[])[0].permission
    expect(p.options).toHaveLength(50)
    expect(p.moreOptions).toBe(30)
    expect(p.question.choices).toHaveLength(50)
    expect(p.question.more).toBe(30)
    expect(Object.keys(p.input)).toHaveLength(50)
    expect(JSON.stringify(p)).not.toContain(TOKEN)
  })
})

describe("a plan to approve", () => {
  it("shows the plan by its known fields, with its own reason, masked and bounded like a question", async () => {
    const long = "step ".repeat(2000)
    held = [
      prompt("perm_p", { request: "plan-approval", planApproval: { plan: `Deploy with ${TOKEN}`, planRef: "plans/one.md", targetModeId: "default", approveOptionId: "yes", rejectOptionId: "no", apiKey: "plain-value" } as never }),
      prompt("perm_long", { request: "plan-approval", planApproval: { plan: long + long, approveOptionId: "yes", rejectOptionId: "no" } as never }),
    ]
    const items = (await get("/approvals/inbox")).json.items as any[]
    const one = items.find(i => i.id === "perm_p")
    expect(one).toMatchObject({ source: "harness-permission", reason: "plan-approval" })
    expect(one.permission.planApproval).toEqual({ plan: "Deploy with [redacted]", planRef: "plans/one.md", targetModeId: "default", approveOptionId: "yes", rejectOptionId: "no" })
    expect(JSON.stringify(one)).not.toContain("plain-value")
    const cut = items.find(i => i.id === "perm_long").permission.planApproval.plan as string
    expect(cut.length).toBeLessThan(4_100)
    expect(cut.endsWith(`... (${(long + long).length} chars)`)).toBe(true)
  })
})

describe("who decided", () => {
  const decided = async (channel: "web_click" | "telegram", actorId?: string) => {
    const r = open()
    await engine.decideByChannel(r.id, "deny", channel, { ipAddress: "x", userAgent: "y", ...(actorId ? { actorId } : {}) })
    const items = (await get("/approvals/inbox?status=denied")).json.items as any[]
    return items.find(i => i.id === r.id)
  }
  it("the owner only where the host recognises them", async () => {
    expect((await decided("telegram", "owner")).decidedBy).toEqual({ kind: "owner", channel: "telegram" })
  })
  it("a person the host does not recognise, or on a channel that proves no owner, is unknown", async () => {
    expect((await decided("telegram", "someone")).decidedBy).toEqual({ kind: "unknown", channel: "telegram" })
    expect((await decided("web_click")).decidedBy).toEqual({ kind: "unknown", channel: "web_click" })
    expect((await decided("web_click", "owner")).decidedBy).toEqual({ kind: "unknown", channel: "web_click" })
  })
  it("a request the daemon refused as undelivered is unknown", async () => {
    const r = open()
    await engine.denyUndelivered(r.id, "gone")
    const item = ((await get("/approvals/inbox?status=denied")).json.items as any[]).find(i => i.id === r.id)
    expect(item.decidedBy).toEqual({ kind: "unknown", channel: "undelivered" })
  })
  it("a delegate is named by its operator; nothing says a rule decided", () => {
    const rec = { decision: { decision: "approved", channel: "delegate", decidedAt: "x", by: "delegated:operator:editor" } } as unknown as ApprovalRecord
    expect(decidedByOf(rec, isOwner)).toEqual({ kind: "delegate", operator: "operator:editor", channel: "delegate" })
    expect(decidedByOf({}, isOwner)).toBeUndefined()
    expect(decidedByOf({ decision: { decision: "approved", channel: "delegate", decidedAt: "x", by: "delegated:" } } as never, isOwner)).toEqual({ kind: "unknown", channel: "delegate" })
  })
  it("a waiting request has no decidedBy", async () => {
    open()
    expect(((await get("/approvals/inbox")).json.items as any[])[0]).not.toHaveProperty("decidedBy")
  })
})

describe("history, filters, paging", () => {
  it("lists finished requests with a filter, newest first, and no held prompt among them", async () => {
    const one = open("one")
    const two = open("two")
    await engine.decideByChannel(one.id, "deny", "web_click", { ipAddress: "x", userAgent: "y" })
    await engine.decideByChannel(two.id, "deny", "web_click", { ipAddress: "x", userAgent: "y" })
    held = [prompt("perm_1")]
    const r = await get("/approvals/inbox?status=denied")
    const items = r.json.items as any[]
    expect(items.every(i => i.source === "approval" && i.state === "denied")).toBe(true)
    const times = items.map(i => i.openedAt as string)
    expect(items).toHaveLength(2)
    expect(times).toEqual([...times].sort().reverse())
    expect(r.json.history).toBe("approvals-only")
  })

  it("applies the session filter to held prompts and drops them for a filter they cannot match", async () => {
    held = [prompt("perm_1", { sessionId: "sess_1" }), prompt("perm_2", { sessionId: "sess_2" })]
    expect(((await get("/approvals/inbox?session=sess_2")).json.items as any[]).map(i => i.id)).toEqual(["perm_2"])
    expect(((await get("/approvals/inbox?category=money")).json.items as any[])).toEqual([])
  })

  it("lists held prompts only for the filters that mean something to them, so a filter added later never shows them", () => {
    const sourcesOf = { permissions: () => [prompt("perm_1")], linkedApprovalIds: () => [] }
    const ids = (filter: Record<string, unknown>) => buildInbox(sourcesOf, () => [], { filter: filter as never, limit: 10 }).items.map(i => i.id)
    expect(ids({})).toEqual(["perm_1"])
    expect(ids({ status: "pending", state: "pending", sessionId: "sess_1" })).toEqual(["perm_1"])
    expect(ids({ somethingAddedLater: "x" })).toEqual([])
    expect(ids({ sourceType: "app" })).toEqual([])
    expect(ids({ somethingAddedLater: undefined })).toEqual(["perm_1"])
  })

  it("pages with a limit and a cursor, without repeating or skipping an item", async () => {
    const ids = [open("a"), open("b"), open("c")].map(r => r.id)
    held = [prompt("perm_1", { requestedAt: new Date(Date.now() + 60_000).toISOString() })]
    const seen: string[] = []
    let cursor: string | undefined
    for (let i = 0; i < 4; i++) {
      const r = await get(`/approvals/inbox?limit=2${cursor ? `&cursor=${cursor}` : ""}`)
      seen.push(...(r.json.items as any[]).map(x => x.id))
      cursor = r.json.nextCursor
      if (!cursor) break
    }
    expect(seen.sort()).toEqual([...ids, "perm_1"].sort())
    expect(new Set(seen).size).toBe(4)
  })

  it("decided=true lists the five decided statuses and never a pending request, a held prompt or a question", () => {
    const base = Array.from({ length: 6 }, (_, i) => open(`r${i}`))
    const statuses = ["pending", "approved", "denied", "expired", "consumed", "cancelled"] as const
    const records = base.map((r, i) => ({ ...r, status: statuses[i]! }) as ApprovalRecord)
    const sourcesOf = { permissions: () => [prompt("perm_1")], linkedApprovalIds: () => [] }
    const page = buildInbox(sourcesOf, f => records.filter(r => f?.status === undefined || r.status === f.status), { filter: {}, decided: true, limit: 50 })
    expect(page.items.map(i => i.source)).toEqual(Array(5).fill("approval"))
    expect(page.items.map(i => (i as any).approval.status).sort()).toEqual(["approved", "cancelled", "consumed", "denied", "expired"])
    expect(page.items.some(i => i.id === base[0]!.id || i.id === "perm_1")).toBe(false)
    // The other filters combine with it; the order is the one of opening, newest first.
    const times = page.items.map(i => i.openedAt)
    expect(times).toEqual([...times].sort().reverse())
  })

  it("decided=true pages without repeating or skipping, and is refused with a value but true, or with status or state", async () => {
    const made = [open("a"), open("b"), open("c"), open("d"), open("e")]
    open("still waiting")
    for (const [i, r] of made.entries()) await engine.decideByChannel(r.id, i % 2 === 0 ? "deny" : "approve", "web_click", { ipAddress: "x", userAgent: "y" })
    held = [prompt("perm_1")]
    const seen: string[] = []
    let cursor: string | undefined
    for (let i = 0; i < 6; i++) {
      const r = await get(`/approvals/inbox?decided=true&limit=2${cursor ? `&cursor=${cursor}` : ""}`)
      expect(r.status).toBe(200)
      seen.push(...(r.json.items as any[]).map(x => x.id))
      cursor = r.json.nextCursor
      if (!cursor) break
    }
    expect([...seen].sort()).toEqual(made.map(r => r.id).sort())
    expect(new Set(seen).size).toBe(5)
    for (const q of ["decided=false", "decided=1", "decided=yes", "decided=true&status=approved", "decided=true&state=denied", "decided=true&status=pending"]) {
      const r = await get(`/approvals/inbox?${q}`)
      expect(r.status, q).toBe(400)
      expect(r.json.error).toBe("invalid_filter")
    }
    expect((await get("/approvals/inbox?decided=")).status).toBe(200)
  })

  it("refuses a limit or cursor it cannot read", async () => {
    for (const q of ["limit=0", "limit=201", "limit=x", "cursor=%%%", "status=nope"]) expect((await get(`/approvals/inbox?${q}`)).status).toBe(400)
  })
})

describe("an old record", () => {
  it("is listed with what it has, and what is not established reads unknown", () => {
    const old = { id: "apr_old", kind: "send", title: "t", status: "approved", requestedAt: "2020-01-01T00:00:00.000Z", requestedBy: { operator: true }, channels: [], payloadHash: "h", decision: { decision: "approved", channel: "web_click", decidedAt: "x" } } as unknown as ApprovalRecord
    const page = buildInbox({ permissions: () => [], linkedApprovalIds: () => [] }, () => [old], { filter: { status: "approved" }, limit: 10 })
    expect(page.items[0]).toMatchObject({ source: "approval", reason: "unknown", state: "unknown", decidedBy: { kind: "unknown", channel: "web_click" } })
  })
})

describe("who may read it", () => {
  it("refuses a call carrying an app call token, with or without anything else", async () => {
    open()
    expect((await get("/approvals/inbox", { "x-agentproto-app-call": "anything" })).status).toBe(403)
    expect((await get("/approvals", { "x-agentproto-app-call": "anything" })).status).toBe(200)
  })

  it("is not served without a session registry", async () => {
    expect((await get("/approvals/inbox", {}, auth({ inbox: undefined }))).status).toBe(404)
    expect(inboxAuthOf(undefined)).toEqual({})
  })

  it("is read from the registry the daemon has: held prompts and the link", async () => {
    const a = open()
    const wired = inboxAuthOf({ listPendingPermissions: () => [prompt("perm_1")] } as never)
    const r = await get("/approvals/inbox", {}, auth(wired))
    expect((r.json.items as any[]).map(i => i.id).sort()).toEqual([a.id, "perm_1"].sort())
  })

  it("is never read through a signed approval link", async () => {
    open()
    const link = (id: string) => ({ action: "read", approvalId: id, auth: { appId: "@agentproto/session-chat", telegramUserId: "42", claims: { approvalId: "a1" } }, actorId: "42" }) as unknown as AppLinkApprovalRequest
    for (const id of ["inbox", "a1"]) {
      const r = await get("/approvals/inbox", {}, auth({ link: link(id), linkActorIds: ["42"], linkChannel: "telegram" }))
      expect(r.status).toBe(403)
      expect(r.json.items).toBeUndefined()
    }
  })
})
