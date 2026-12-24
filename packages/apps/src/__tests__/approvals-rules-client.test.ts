/**
 * The Rules tab's client: the code taken from the address, the exchange for a token, reads one after the other, and one clear answer for every refusal.
 * No DOM, no network: the fetch is handed in. Every value is invented.
 */
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { GRANT_CODE_HEADER, GRANT_HEADER, GRANT_TTL_HEADER, codeOf, createRulesClient, takeCode, type FetchLike } from "../approvals/ui/rules-client.js"
import { problemTextFor } from "../approvals/ui/rules-render.js"
import { rulesBody, previewBody } from "./approvals-rules-fixtures.js"

const CODE = `arc_${"C".repeat(43)}`
const TOKEN = `art_${"T".repeat(43)}`

interface Seen { path: string; headers: Record<string, string> }
type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; throws?: true; holdFor?: Promise<void> }
function rig(replies: Reply[]) {
  const seen: Seen[] = []
  let i = 0
  const fetchImpl: FetchLike = async (path, init) => {
    seen.push({ path, headers: init.headers })
    const r = replies[Math.min(i++, replies.length - 1)]!
    if (r.holdFor) await r.holdFor
    if (r.throws) throw new Error("network")
    const h = r.headers ?? {}
    return { status: r.status ?? 200, headers: { get: n => h[n] ?? null }, json: async () => { if (r.body === undefined) throw new Error("no body"); return r.body } }
  }
  return { seen, fetchImpl }
}
const first: Reply = { body: rulesBody(), headers: { [GRANT_HEADER]: TOKEN, [GRANT_TTL_HEADER]: "900" } }

describe("the code in the address", () => {
  it("is read from the fragment and the fragment is erased at once, whatever it held", () => {
    for (const hash of [`#code=${CODE}`, `#code=${CODE}&x=1`, "#code=", "#other", "#"]) {
      const calls: string[] = []
      const got = takeCode({ hash, pathname: "/apps/%40agentproto%2Fapprovals/ui", search: "?a=1" }, { replaceState: (_d, _u, url) => void calls.push(url) })
      expect(got, hash).toBe(codeOf(hash))
      expect(calls, hash).toEqual(["/apps/%40agentproto%2Fapprovals/ui?a=1"])
    }
    const none: string[] = []
    expect(takeCode({ hash: "", pathname: "/x", search: "" }, { replaceState: (_d, _u, url) => void none.push(url) })).toBeUndefined()
    expect(none).toEqual([])
    expect(codeOf(`#code=${"x".repeat(201)}`)).toBeUndefined()
  })
})

describe("the client", () => {
  it("presents the code on the first read of the rules only, keeps the token, and uses it on the next read", async () => {
    const { seen, fetchImpl } = rig([first, { body: previewBody() }, { body: rulesBody() }])
    const c = createRulesClient(fetchImpl, CODE)
    expect(c.hasCode()).toBe(true)
    expect(c.granted()).toBe(false)
    const a = await c.rules()
    expect(a.ok).toBe(true)
    expect(c.hasCode()).toBe(false)
    expect(c.granted()).toBe(true)
    const b = await c.preview({ agent: "drafter", target: "app:crm/send_mail" })
    expect(b.ok).toBe(true)
    expect((await c.rules()).ok).toBe(true)
    expect(seen.map(s => s.headers[GRANT_CODE_HEADER])).toEqual([CODE, undefined, undefined])
    expect(seen.map(s => s.headers[GRANT_HEADER])).toEqual([undefined, TOKEN, TOKEN])
    // Neither secret is ever part of an address.
    for (const s of seen) expect(s.path).not.toMatch(/arc_|art_|code=|token/)
  })

  it("reads one after the other: a preview asked while the rules are still being read waits for the token", async () => {
    let release!: () => void
    const held = new Promise<void>(r => (release = r))
    const { seen, fetchImpl } = rig([{ ...first, holdFor: held }, { body: previewBody() }, { body: rulesBody() }])
    const c = createRulesClient(fetchImpl, CODE)
    const rules = c.rules()
    const preview = c.preview({ agent: "drafter", target: "app:crm/send_mail" })
    const rules2 = c.rules()
    await Promise.resolve()
    expect(seen).toHaveLength(1)
    release()
    const [a, b, d] = await Promise.all([rules, preview, rules2])
    expect([a.ok, b.ok, d.ok]).toEqual([true, true, true])
    expect(seen.map(s => s.path.split("?")[0])).toEqual(["/approvals/rules", "/approvals/rules/preview", "/approvals/rules"])
    expect(seen[0]!.headers[GRANT_CODE_HEADER]).toBe(CODE)
    for (const s of seen.slice(1)) expect(s.headers[GRANT_CODE_HEADER]).toBeUndefined()
    for (const s of seen.slice(1)) expect(s.headers[GRANT_HEADER]).toBe(TOKEN)
  })

  it("never presents the code twice, even when the first presentation failed", async () => {
    const { seen, fetchImpl } = rig([{ throws: true }, first])
    const c = createRulesClient(fetchImpl, CODE)
    expect(await c.rules()).toEqual({ ok: false, problem: "code-lost" })
    expect(await c.rules()).toMatchObject({ ok: false })
    expect(seen).toHaveLength(1)
  })

  it("with no code and no token it asks the daemon nothing and says how to open the tab", async () => {
    const { seen, fetchImpl } = rig([first])
    const c = createRulesClient(fetchImpl, undefined)
    expect(await c.rules()).toEqual({ ok: false, problem: "required" })
    expect(await c.preview({ agent: "a", target: "b" })).toEqual({ ok: false, problem: "required" })
    expect(seen).toEqual([])
    expect(problemTextFor("required")).toMatch(/agentproto approvals panel/)
    expect(problemTextFor("required")).toMatch(/other tabs work/)
  })

  it("a preview alone, with a code held, does not spend it", async () => {
    const { seen, fetchImpl } = rig([first])
    const c = createRulesClient(fetchImpl, CODE)
    expect(await c.preview({ agent: "a", target: "b" })).toMatchObject({ ok: false, problem: "required" })
    expect(seen).toEqual([])
    expect(c.hasCode()).toBe(true)
  })

  it("says what happened for every refusal the daemon gives, and then asks nothing more", async () => {
    const table: Array<[string, string]> = [
      ["grant_code_used", "code-used"], ["grant_code_expired", "code-expired"], ["grant_code_invalid", "code-invalid"],
      ["grant_expired", "ended"], ["grant_invalid", "invalid"], ["grant_required", "required"], ["something_else", "invalid"],
    ]
    for (const [error, problem] of table) {
      const { seen, fetchImpl } = rig([{ status: 403, body: { error } }])
      const c = createRulesClient(fetchImpl, CODE)
      expect(await c.rules(), error).toEqual({ ok: false, problem })
      expect(await c.preview({ agent: "a", target: "b" }), error).toEqual({ ok: false, problem })
      expect(await c.rules(), error).toEqual({ ok: false, problem })
      expect(seen, error).toHaveLength(1)
      expect(c.granted()).toBe(false)
      expect(problemTextFor(problem as never)).toMatch(/agentproto approvals panel|operator only/)
    }
    // A token that the daemon stops accepting ends the grant the same way.
    const { fetchImpl } = rig([first, { status: 403, body: { error: "grant_expired" } }])
    const c = createRulesClient(fetchImpl, CODE)
    await c.rules()
    expect(c.granted()).toBe(true)
    expect(await c.rules()).toEqual({ ok: false, problem: "ended" })
    expect(c.granted()).toBe(false)
  })

  it("drops the token when the 15 minutes are over, without asking the daemon", async () => {
    let t = 1_000
    const { seen, fetchImpl } = rig([first, { body: rulesBody() }])
    const c = createRulesClient(fetchImpl, CODE, () => t)
    await c.rules()
    t += 899_000
    expect(c.granted()).toBe(true)
    t += 1_000
    expect(c.granted()).toBe(false)
    expect(await c.rules()).toEqual({ ok: false, problem: "ended" })
    expect(seen).toHaveLength(1)
  })

  it("an answer to the code that carries no token is a failure, not a grant", async () => {
    const { fetchImpl } = rig([{ body: rulesBody() }])
    const c = createRulesClient(fetchImpl, CODE)
    expect(await c.rules()).toEqual({ ok: false, problem: "code-lost" })
    expect(c.granted()).toBe(false)
  })

  it("a failed read that carried the code ends the grant with its own answer: the next read never says that no code was given", async () => {
    const table: Array<[string, Reply, string]> = [
      ["a daemon that does not know the route", { status: 404, body: {} }, "old"],
      ["a bad request", { status: 400, body: { message: "no" } }, "code-lost"],
      ["a server error", { status: 500, body: {} }, "code-lost"],
      ["a network error", { throws: true }, "code-lost"],
      ["an answer with no token", { body: rulesBody() }, "code-lost"],
      ["a refusal that names nothing", { status: 403, body: {} }, "invalid"],
    ]
    for (const [name, reply, after] of table) {
      const { seen, fetchImpl } = rig([reply, first])
      const c = createRulesClient(fetchImpl, CODE)
      expect((await c.rules()).ok, name).toBe(false)
      expect(await c.rules(), name).toEqual({ ok: false, problem: after })
      expect(await c.preview({ agent: "a", target: "b" }), name).toEqual({ ok: false, problem: after })
      expect(seen, name).toHaveLength(1)
      expect(c.granted(), name).toBe(false)
    }
    // An answer that carried the token but could not be read: the read is held, and the next one is made with the token.
    const { seen, fetchImpl } = rig([{ ...first, body: { ok: true } }, { body: previewBody() }])
    const c = createRulesClient(fetchImpl, CODE)
    expect(await c.rules()).toEqual({ ok: false, problem: "unreadable" })
    expect((await c.preview({ agent: "a", target: "b" })).ok).toBe(true)
    expect(seen[1]!.headers[GRANT_HEADER]).toBe(TOKEN)
  })

  it("tells an old daemon, a refused preview, a server error and an unreadable body apart, and none of them reads as an empty list", async () => {
    const old = createRulesClient(rig([{ status: 404, body: {} }]).fetchImpl, CODE)
    expect(await old.rules()).toEqual({ ok: false, problem: "old" })
    const server = createRulesClient(rig([{ status: 500, body: {} }]).fetchImpl, CODE)
    expect(await server.rules()).toEqual({ ok: false, problem: "code-lost" })
    // With the token held, a failed read is only a failed read: the token stays, and the next read is made with it.
    const held = rig([first, { status: 500, body: {} }, { body: rulesBody() }])
    const heldClient = createRulesClient(held.fetchImpl, CODE)
    await heldClient.rules()
    expect(await heldClient.rules()).toEqual({ ok: false, problem: "error" })
    expect(heldClient.granted()).toBe(true)
    expect((await heldClient.rules()).ok).toBe(true)
    expect(held.seen[2]!.headers[GRANT_HEADER]).toBe(TOKEN)
    expect(problemTextFor("error")).toBe("The rules could not be read. Try again.")
    expect(problemTextFor("code-lost")).toMatch(/code is spent.*agentproto approvals panel/)
    const odd = createRulesClient(rig([{ ...first, body: { ok: true } }]).fetchImpl, CODE)
    expect(await odd.rules()).toEqual({ ok: false, problem: "unreadable" })
    const bad = createRulesClient(rig([first, { status: 400, body: { error: "invalid_agent", message: "\"x\" does not name an agent" } }]).fetchImpl, CODE)
    await bad.rules()
    expect(await bad.preview({ agent: "x", target: "t" })).toEqual({ ok: false, problem: "bad-input", message: "\"x\" does not name an agent" })
    expect(bad.granted()).toBe(true)
  })

  it("sends the preview's words as a query, and only the category that was typed", async () => {
    const { seen, fetchImpl } = rig([first, { body: previewBody() }, { body: previewBody() }])
    const c = createRulesClient(fetchImpl, CODE)
    await c.rules()
    await c.preview({ agent: "operator:drafter", target: "app:crm/send_mail", category: "send" })
    await c.preview({ agent: "drafter", target: "a b&c=d", category: "" })
    const q = (i: number) => new URL(seen[i]!.path, "http://x").searchParams
    expect(Object.fromEntries(q(1))).toEqual({ agent: "operator:drafter", target: "app:crm/send_mail", category: "send" })
    expect(Object.fromEntries(q(2))).toEqual({ agent: "drafter", target: "a b&c=d" })
  })
})

/** `insertAdjacentHTML` given anything but a literal (a template or a string): a variable could hold markup that came from the daemon. */
const RAW_INSERT = /insertAdjacentHTML\(\s*"[a-z]+",(?!\s*[`"])/

describe("the page's own files", () => {
  it("the check on `insertAdjacentHTML` lets a template through, space or not, and catches a variable", () => {
    expect(RAW_INSERT.test('el.insertAdjacentHTML("beforeend", `<div class="empty">${MORE_NOTE}</div>`)')).toBe(false)
    expect(RAW_INSERT.test('el.insertAdjacentHTML("beforeend",`<div></div>`)')).toBe(false)
    expect(RAW_INSERT.test('el.insertAdjacentHTML( "beforeend",\n   "<div></div>")')).toBe(false)
    expect(RAW_INSERT.test('el.insertAdjacentHTML("beforeend", html)')).toBe(true)
    expect(RAW_INSERT.test('el.insertAdjacentHTML("beforeend",html)')).toBe(true)
    expect(RAW_INSERT.test('el.insertAdjacentHTML("afterbegin",  page.html)')).toBe(true)
  })

  it("keep nothing in a storage, a cookie or a database, and run no string as code", () => {
    const dir = fileURLToPath(new URL("../approvals/ui/", import.meta.url))
    const files = readdirSync(dir).filter(f => f.endsWith(".ts") && !f.endsWith(".d.ts"))
    expect(files).toEqual(expect.arrayContaining(["main.ts", "rules-client.ts", "rules-read.ts", "rules-render.ts"]))
    for (const f of files) {
      const src = readFileSync(join(dir, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
      expect(src, f).not.toMatch(/localStorage|sessionStorage|document\.cookie|indexedDB|\beval\(|new Function\(|\.outerHTML\s*=/)
      expect(src, f).not.toMatch(RAW_INSERT)
    }
  })
})
