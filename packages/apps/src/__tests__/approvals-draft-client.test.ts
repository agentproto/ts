/** The client's draft calls: the token on every one, a POST only on the three declared paths, and a refusal of the daemon's own told apart from the end of the grant. Every value is invented. */
import { describe, expect, it } from "vitest"

import { GRANT_HEADER, GRANT_TTL_HEADER, createRulesClient, type FetchLike } from "../approvals/ui/rules-client.js"
import { rulesBody } from "./approvals-rules-fixtures.js"
import { draftOf, requestOf, stateBody } from "./approvals-draft-fixtures.js"

const CODE = `arc_${"C".repeat(43)}`
const TOKEN = `art_${"T".repeat(43)}`
interface Seen { path: string; method?: string; body?: string; headers: Record<string, string> }
type Reply = { status?: number; body?: unknown; headers?: Record<string, string> }

function rig(replies: Reply[]) {
  const seen: Seen[] = []
  let i = 0
  const fetchImpl: FetchLike = async (path, init) => {
    seen.push({ path, headers: init.headers, ...(init.method ? { method: init.method } : {}), ...(init.body !== undefined ? { body: init.body } : {}) })
    const r = replies[Math.min(i++, replies.length - 1)]!
    const h = r.headers ?? {}
    return { status: r.status ?? 200, headers: { get: n => h[n.toLowerCase()] ?? h[n] ?? null }, json: async () => r.body }
  }
  return { seen, fetchImpl }
}
const opening: Reply = { body: rulesBody(), headers: { [GRANT_HEADER]: TOKEN, [GRANT_TTL_HEADER]: "900" } }
async function granted(more: Reply[]) {
  const t = rig([opening, ...more])
  const client = createRulesClient(t.fetchImpl, CODE)
  await client.rules()
  return { ...t, client }
}

describe("the draft calls", () => {
  it("carry the token, never the code, and POST only the three paths", async () => {
    const t = await granted([{ body: { ok: true, draft: draftOf() } }, { body: { ok: true, request: requestOf() } }, { body: { ok: true, request: requestOf({ status: "cancelled" }) } }, { body: stateBody(draftOf(), requestOf()) }])
    expect((await t.client.prepare({ kind: "remove" })).ok).toBe(true)
    expect((await t.client.send()).ok).toBe(true)
    expect((await t.client.cancel()).ok).toBe(true)
    expect((await t.client.draftState()).ok).toBe(true)
    const calls = t.seen.slice(1)
    expect(calls.map(c => `${c.method ?? "GET"} ${c.path}`)).toEqual(["POST /approvals/rules/draft", "POST /approvals/rules/draft/send", "POST /approvals/rules/draft/cancel", "GET /approvals/rules/draft"])
    for (const c of calls) { expect(c.headers[GRANT_HEADER]).toBe(TOKEN); expect(c.headers["x-approvals-code"]).toBeUndefined() }
    expect(calls[0]!.body).toBe('{"kind":"remove"}')
    expect(calls[3]!.body).toBeUndefined()
  })
  it("make no call with no grant, and say why", async () => {
    const t = rig([{ body: {} }])
    const client = createRulesClient(t.fetchImpl, undefined)
    expect(await client.prepare({})).toEqual({ ok: false, problem: "required" })
    expect(t.seen).toHaveLength(0)
  })
  it("tell a refusal of the daemon's own, with its code and words, from the end of the grant", async () => {
    const t = await granted([{ status: 409, body: { error: "request_open", message: "already sent" } }, { status: 404, body: { error: "no_draft", message: "prepare one again" } }, { status: 429, body: { error: "too_many_drafts", message: "later" } }, { body: stateBody() }])
    expect(await t.client.send()).toEqual({ ok: false, problem: "refused", code: "request_open", message: "already sent" })
    expect(await t.client.send()).toMatchObject({ problem: "refused", code: "no_draft" })
    expect(await t.client.prepare({})).toMatchObject({ problem: "refused", code: "too_many_drafts" })
    expect(t.client.granted()).toBe(true)
    expect((await t.client.draftState()).ok).toBe(true)
  })
  it("end the grant on a refused grant, as the reads do", async () => {
    const t = await granted([{ status: 403, body: { error: "grant_expired" } }])
    expect(await t.client.draftState()).toEqual({ ok: false, problem: "ended" })
    expect(t.client.granted()).toBe(false)
    expect(await t.client.send()).toEqual({ ok: false, problem: "ended" })
  })
  it("read an answer it cannot read as unreadable, and an old daemon (a 404 with no code) as old", async () => {
    const t = await granted([{ body: { ok: true, draft: { id: 1 } } }, { status: 404, body: undefined }])
    expect(await t.client.prepare({})).toEqual({ ok: false, problem: "unreadable" })
    expect(await t.client.draftState()).toEqual({ ok: false, problem: "old" })
  })
  it("do not read an answer that says it is larger than the ceiling", async () => {
    const t = await granted([{ body: stateBody(), headers: { "content-length": String(700 * 1024) } }])
    expect(await t.client.draftState()).toEqual({ ok: false, problem: "unreadable" })
  })
})
