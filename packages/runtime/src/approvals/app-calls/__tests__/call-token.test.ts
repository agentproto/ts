/**
 * The call token and the proof under a written `allow` rule: a token that is good, absent, unknown, expired or
 * another app's; a rule that allows, asks, denies, is the tool's own default or was removed; one answer per call.
 */

import { createServer, request, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createCallGate, type CallGate, type LoadedRules } from "../../call-gate/gate.js"
import type { GateCall } from "../../call-gate/types.js"
import { parseRulesBlock } from "../../rules/parse.js"
import type { RulesInput } from "../../rules/types.js"
import { revokeSessionTokens } from "../../../sessions/credentials.js"
import { answerCallProof, handleAppCallProof } from "../proof.js"
import { openWithCallToken } from "../open.js"
import { scrubCallTokenError, scrubCallTokens } from "../scrub.js"
import { APP_CALL_MAX_REQUESTS, APP_CALL_TOKEN_HEADER, clearCallTokens, mintCallToken, revocationMark, revokedSince, revokeCallTokensOf, verifyCallToken } from "../tokens.js"

const TARGET = "app:@example/notes/send"
const none: RulesInput = { sealed: { state: "absent" }, unsealed: { state: "absent" } }
const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })

let rules: RulesInput
let refused = false

function gate(): CallGate {
  return createCallGate({
    loadRules: async (): Promise<LoadedRules> => ({ input: rules, sealMissing: false }),
    chainOf: () => ({ agent: {}, launchers: [] }),
    attestedOperatorOf: () => undefined,
    findApprovalForCall: () => undefined,
    findRefusal: () => (refused ? { id: "apr_no" } : undefined),
  })
}

const gateCall = (extra: Partial<GateCall> = {}): GateCall => ({
  site: "app", target: TARGET, payload: { inputHash: "h1" }, sessionId: "sess_a", declaredDefault: "always", mutates: true, ...extra,
})

const mint = (over: Partial<Parameters<typeof mintCallToken>[0]> = {}) =>
  mintCallToken({ appId: "@example/notes", toolId: "send", sessionId: "sess_a", sessionProved: true, gateCall: gateCall(), ...over })

beforeEach(() => { rules = none; refused = false; clearCallTokens() })
afterEach(() => { clearCallTokens() })

describe("the token", () => {
  it("is good while the call runs and unknown after it ends", () => {
    const { token, end } = mint()
    expect(verifyCallToken(token)).toMatchObject({ ok: true, grant: { appId: "@example/notes", toolId: "send", sessionId: "sess_a" } })
    end()
    expect(verifyCallToken(token)).toMatchObject({ ok: false, code: "app_call_unknown" })
    end() // idempotent
  })

  it("is refused when absent, malformed, made up, expired", () => {
    expect(verifyCallToken(undefined)).toMatchObject({ ok: false, code: "app_call_malformed" })
    expect(verifyCallToken("apct_short")).toMatchObject({ ok: false, code: "app_call_malformed" })
    expect(verifyCallToken(`apct_${"A".repeat(43)}`)).toMatchObject({ ok: false, code: "app_call_unknown" })
    const { token } = mint({ timeoutMs: 1_000, now: 1_000 })
    expect(verifyCallToken(token, 1_500)).toMatchObject({ ok: true })
    expect(verifyCallToken(token, 2_001)).toMatchObject({ ok: false, code: "app_call_expired" })
    expect(verifyCallToken(token, 1_500)).toMatchObject({ ok: false, code: "app_call_unknown" })
  })

  it("never outlives the ceiling whatever the tool's timeout says", () => {
    const { token } = mint({ timeoutMs: 10 * 60 * 60_000, now: 0 })
    expect(verifyCallToken(token, 31 * 60_000)).toMatchObject({ ok: false, code: "app_call_expired" })
  })

  it("dies with its session, only that session's", () => {
    const a = mint({ sessionId: "sess_a" })
    const b = mint({ sessionId: "sess_b" })
    revokeSessionTokens("sess_a")
    expect(verifyCallToken(a.token).ok).toBe(false)
    expect(verifyCallToken(b.token).ok).toBe(true)
  })

  it("is unknown after a restart (the table is memory only)", () => {
    const { token } = mint()
    clearCallTokens()
    expect(verifyCallToken(token)).toMatchObject({ ok: false, code: "app_call_unknown" })
  })
})

describe("the proof under a written allow rule", () => {
  const allowRule = () => { rules = sealed({ defaults: { rules: { [TARGET]: "allow" } } }) }

  it("is given once, as a rule's answer, never a human's", async () => {
    allowRule()
    const { token } = mint()
    const first = await answerCallProof(token, { appId: "@example/notes", tool: "send" }, gate())
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ proof: "rule", decidedBy: "rule", once: true, appId: "@example/notes", tool: "send", session: { proved: true, id: "sess_a" } })
    expect((first.body.rules as string[]).length).toBeGreaterThan(0)
    const again = await answerCallProof(token, {}, gate())
    expect(again).toMatchObject({ status: 403, body: { error: "app_call_proof_used" } })
  })

  it("two answers at once: one proof", async () => {
    allowRule()
    const { token } = mint()
    const g = gate()
    const both = await Promise.all([answerCallProof(token, {}, g), answerCallProof(token, {}, g)])
    expect(both.map(a => a.status).sort()).toEqual([200, 403])
  })

  it("does not name a session the daemon only heard declared", async () => {
    allowRule()
    const { token } = mint({ sessionProved: false })
    const a = await answerCallProof(token, {}, gate())
    expect(a.status).toBe(200)
    expect(a.body.session).toMatchObject({ proved: false })
    expect(JSON.stringify(a.body)).not.toContain("sess_a")
  })

  const refusals: Array<[string, () => void, string?]> = [
    ["no rules block at all", () => { rules = none }],
    ["the tool's own auto default, no rule naming it", () => { rules = sealed({ defaults: { rules: { "app:@example/other/x": "deny" } } }) }],
    ["an ask rule", () => { rules = sealed({ defaults: { rules: { [TARGET]: { decision: "ask", approver: ["owner"] } } } }) }],
    ["a deny rule", () => { rules = sealed({ defaults: { rules: { [TARGET]: "deny" } } }) }],
    ["an allow whose content a human already refused", () => { allowRule(); refused = true }],
  ]
  it.each(refusals)("is refused under %s", async (_name, setup) => {
    setup()
    const { token } = mint({ gateCall: gateCall({ declaredDefault: "auto", mutates: false }) })
    const a = await answerCallProof(token, {}, gate())
    expect(a).toMatchObject({ status: 403, body: { error: "no_rule_proof" } })
    expect(JSON.stringify(a.body)).not.toContain("proof\":\"rule")
  })

  it("is refused when the rule is removed between the launch and the proof, and may ask again", async () => {
    allowRule()
    const { token } = mint()
    rules = none
    expect((await answerCallProof(token, {}, gate())).status).toBe(403)
    allowRule()
    expect((await answerCallProof(token, {}, gate())).status).toBe(200)
  })

  const tokens: Array<[string, () => string | undefined, string]> = [
    ["absent", () => undefined, "app_call_token_required"],
    ["malformed", () => "nope", "app_call_malformed"],
    ["unknown", () => `apct_${"B".repeat(43)}`, "app_call_unknown"],
    ["ended", () => { const m = mint(); m.end(); return m.token }, "app_call_unknown"],
  ]
  it.each(tokens)("the %s token is refused, never read as no token", async (_n, get, code) => {
    allowRule()
    expect(await answerCallProof(get(), {}, gate())).toMatchObject({ status: 403, body: { error: code } })
  })

  it("a token of another app or tool is refused", async () => {
    allowRule()
    const { token } = mint()
    expect(await answerCallProof(token, { appId: "@example/other" }, gate())).toMatchObject({ status: 403, body: { error: "app_call_mismatch" } })
    expect(await answerCallProof(token, { tool: "delete" }, gate())).toMatchObject({ status: 403, body: { error: "app_call_mismatch" } })
    expect((await answerCallProof(token, { appId: "@example/notes" }, gate())).status).toBe(200)
  })

  it("a call with no judged gate call gets no proof", async () => {
    allowRule()
    const { token } = mint({ gateCall: undefined })
    expect(await answerCallProof(token, {}, gate())).toMatchObject({ status: 403, body: { error: "no_rule_proof" } })
  })
})

describe("nothing leaks", () => {
  const tok = () => mint().token

  it("scrubs a token from text, nested values and keys", () => {
    const token = tok()
    const clean = scrubCallTokens({ a: `x ${token} y`, b: [token], [token]: 1 })
    expect(JSON.stringify(clean)).not.toContain(token)
  })

  it("returns a value that holds no token as the same object", () => {
    const v = { a: ["plain"], when: new Date(0) }
    expect(scrubCallTokens(v)).toBe(v)
  })

  it("examines a value however deep it is nested", () => {
    const token = tok()
    let deep: unknown = token
    for (let i = 0; i < 50_000; i++) deep = [deep]
    let out: unknown = scrubCallTokens(deep)
    let depth = 0
    while (Array.isArray(out)) { out = out[0]; depth++ }
    expect(depth).toBe(50_000)
    expect(out).toBe("[app-call-token]")
  })

  it("follows a cycle once", () => {
    const token = tok()
    const a: Record<string, unknown> = { t: token }
    a.self = a
    const clean = scrubCallTokens(a) as Record<string, unknown>
    expect(clean.t).toBe("[app-call-token]")
    expect(clean.self).toBe(clean)
  })

  it("masks what an error carries beyond its message: cause, stderr, stdout, stack, members", () => {
    const token = tok()
    const cause = new Error(`inner ${token}`)
    const err = Object.assign(new Error("failed", { cause }), { code: "boom", stderr: `env ${token}`, stdout: Buffer.from(`out ${token}`) })
    const agg = new AggregateError([new Error(`m ${token}`)], "many")
    for (const e of [err, agg]) {
      const clean = scrubCallTokenError(e) as Error & { code?: string; stderr?: string; cause?: Error }
      expect(clean).toBeInstanceOf(Error)
      expect(JSON.stringify(Object.getOwnPropertyNames(clean).map(n => String((clean as unknown as Record<string, unknown>)[n])))).not.toContain(token)
      expect(String(clean.stack)).not.toContain(token)
    }
    const clean = scrubCallTokenError(err) as Error & { code?: string; stderr?: string; cause?: Error; stdout?: Buffer }
    expect(clean.code).toBe("boom")
    expect(clean.stderr).not.toContain(token)
    expect(clean.cause?.message).not.toContain(token)
    expect(clean.stdout?.toString()).not.toContain(token)
    const other = new Error("plain")
    expect(scrubCallTokenError(other)).toBe(other)
  })

  it("keeps a Date, a Buffer, a Map and a Set a Date, a Buffer, a Map and a Set", () => {
    const token = tok()
    const when = new Date(5)
    const bytes = Buffer.from("no secret here")
    const clean = scrubCallTokens({ when, bytes, map: new Map([["k", `v ${token}`]]), set: new Set([1, `s ${token}`]) })
    expect(clean.when).toBe(when)
    expect(clean.bytes).toBe(bytes)
    expect(clean.map).toBeInstanceOf(Map)
    expect(clean.map.get("k")).toBe("v [app-call-token]")
    expect(clean.set).toBeInstanceOf(Set)
    expect([...clean.set]).toEqual([1, "s [app-call-token]"])
    const masked = scrubCallTokens({ bytes: Buffer.from(`a ${token} b`) })
    expect(Buffer.isBuffer(masked.bytes)).toBe(true)
    expect(masked.bytes.toString()).toBe("a [app-call-token] b")
  })

  it("never runs an accessor, and a throwing one does not fail the call", () => {
    const token = tok()
    let ran = 0
    const o: Record<string, unknown> = { t: token }
    Object.defineProperty(o, "boom", { enumerable: true, get() { ran++; throw new Error("getter ran") } })
    Object.defineProperty(o, "leak", { enumerable: true, get() { ran++; return token } })
    const clean = scrubCallTokens(o)
    expect(ran).toBe(0)
    expect(clean.t).toBe("[app-call-token]")
    expect(JSON.stringify(clean)).not.toContain(token)
    const err = Object.assign(new Error(`e ${token}`), {})
    Object.defineProperty(err, "detail", { get() { throw new Error("nope") } })
    expect(() => scrubCallTokenError(err)).not.toThrow()
  })

  it("copies an array by descriptor: indices, extra keys, length, and never runs an accessor", () => {
    const token = tok()
    let ran = 0
    const a: unknown[] = [`i ${token}`, 2]
    ;(a as unknown as Record<string, unknown>).extra = `x ${token}`
    Object.defineProperty(a, 2, { enumerable: true, configurable: true, get() { ran++; return token } })
    a.length = 5
    const clean = scrubCallTokens(a) as unknown[] & { extra?: string }
    expect(ran).toBe(0)
    expect(Array.isArray(clean)).toBe(true)
    expect(clean.length).toBe(5)
    expect(clean[0]).toBe("i [app-call-token]")
    expect(clean[1]).toBe(2)
    expect(clean.extra).toBe("x [app-call-token]")
    expect(2 in clean).toBe(false)
    expect(JSON.stringify(clean)).not.toContain(token)
  })

  it("examines a non-enumerable property and a symbol-keyed one", () => {
    const token = tok()
    const sym = Symbol("s")
    const o: Record<string | symbol, unknown> = { a: 1 }
    Object.defineProperty(o, "hidden", { value: `h ${token}`, enumerable: false, writable: true, configurable: true })
    o[sym] = [`s ${token}`]
    const clean = scrubCallTokens(o)
    expect(clean.hidden).toBe("h [app-call-token]")
    expect(Object.getOwnPropertyDescriptor(clean, "hidden")?.enumerable).toBe(false)
    expect(clean[sym]).toEqual(["s [app-call-token]"])
  })

  it("keeps a class instance's type and masks its fields", () => {
    const token = tok()
    class Note { constructor(public text: string) {} }
    const clean = scrubCallTokens(new Note(`n ${token}`))
    expect(clean).toBeInstanceOf(Note)
    expect(clean.text).toBe("n [app-call-token]")
  })
})

describe("the revocation mark", () => {
  it("says whether a session was revoked after the mark, and only that session", () => {
    const mark = revocationMark()
    expect(revokedSince("sess_a", mark)).toBe(false)
    revokeCallTokensOf("sess_a")
    expect(revokedSince("sess_a", mark)).toBe(true)
    expect(revokedSince("sess_b", mark)).toBe(false)
    expect(revokedSince("sess_a", revocationMark())).toBe(false)
  })

  it("stays bounded and fails towards withholding a token, never towards giving one", () => {
    const mark = revocationMark()
    for (let i = 0; i < 5_000; i++) revokeCallTokensOf(`sess_${i}`)
    // The earliest revocations were forgotten: every older mark now reads "revoked since".
    expect(revokedSince("sess_0", mark)).toBe(true)
    expect(revokedSince("never_seen", mark)).toBe(true)
    expect(revokedSince("never_seen", revocationMark())).toBe(false)
  })
})

describe("the places of requests", () => {
  const stubEngine = (fail: () => boolean) => ({ request: () => { if (fail()) throw new Error("engine says no"); return { id: "apr_x", operationId: "op_other" } } }) as never

  it("a request that fails gives its place back; a repeat of an open one takes none", async () => {
    rules = none
    const { token } = mint()
    let failing = true
    const engine = stubEngine(() => failing)
    for (let i = 0; i < 9; i++) expect((await openWithCallToken(token, { kind: "k", title: "t", payload: { i } }, engine, gate())).status).toBe(400)
    failing = false
    // The stub returns another operation than the one asked for: every answer is a repeat, none takes a place.
    for (let i = 0; i < 9; i++) expect((await openWithCallToken(token, { kind: "k", title: "t", payload: { i } }, engine, gate())).status).toBe(201)
  })

  it("answers 429 only once every place is really taken", async () => {
    const { token } = mint()
    const created = { request: (input: { intake: { operationId: string } }) => ({ id: "apr_y", operationId: input.intake.operationId }) } as never
    const statuses: number[] = []
    for (let i = 0; i < APP_CALL_MAX_REQUESTS + 2; i++) statuses.push((await openWithCallToken(token, { kind: "k", title: "t", payload: { i } }, created, gate())).status)
    expect(statuses).toEqual([...Array(APP_CALL_MAX_REQUESTS).fill(201), 429, 429])
  })
})

describe("the route", () => {
  let server: Server
  let port: number
  beforeEach(async () => {
    server = createServer((req, res) => { void handleAppCallProof(req, res) })
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
    port = (server.address() as AddressInfo).port
  })
  afterEach(async () => { await new Promise<void>(r => server.close(() => r())) })

  const send = (method: string, headers: Record<string, string>, body = "{}") =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/apps/call-proof", method, headers: { "content-type": "application/json", ...headers } }, res => {
        let raw = ""
        res.on("data", c => { raw += String(c) })
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) as Record<string, unknown> }))
      })
      req.on("error", reject)
      req.end(method === "GET" ? undefined : body)
    })

  it("refuses a bad method, a forwarded request and a missing or false token", async () => {
    const { token } = mint()
    expect((await send("GET", { [APP_CALL_TOKEN_HEADER]: token })).status).toBe(405)
    expect(await send("POST", { [APP_CALL_TOKEN_HEADER]: token, "x-forwarded-for": "203.0.113.9" })).toMatchObject({ status: 403, body: { error: "app_call_not_local" } })
    expect(await send("POST", {})).toMatchObject({ status: 403, body: { error: "app_call_token_required" } })
    expect(await send("POST", { [APP_CALL_TOKEN_HEADER]: `apct_${"C".repeat(43)}` })).toMatchObject({ status: 403, body: { error: "app_call_unknown" } })
  })

  it("a good token with no gate installed gets no proof, and an unreadable body is not a proof", async () => {
    const { token } = mint()
    expect(await send("POST", { [APP_CALL_TOKEN_HEADER]: token }, "not json")).toMatchObject({ status: 403, body: { error: "no_rule_proof" } })
  })
})
