/**
 * The read grant of the rules panel, without a server: the store (one-time code, token, caps, clock) and the route that mints a code,
 * judged for every kind of caller proof. Every value is invented.
 */
import type { IncomingMessage, ServerResponse } from "node:http"
import { describe, expect, it } from "vitest"

import { GRANT_CODE_TTL_MS, GRANT_MAX_CODES, GRANT_MAX_TOKENS, GRANT_TOKEN_TTL_MS, createRulesGrants } from "../approvals/rules-read/grants.js"
import { handleRulesGrantMint } from "../approvals/rules-read/route.js"
import { APP_CALL_TOKEN_HEADER } from "../approvals/app-calls/tokens.js"
import { runWithProof } from "../operator-proof/context.js"
import type { CallerProof } from "../operator-proof/caller.js"

const clock = (start = 1_000_000) => { let t = start; return { now: () => t, advance: (ms: number) => { t += ms } } }
const store = (c = clock()) => ({ c, grants: createRulesGrants({ now: c.now }) })

describe("the code and the token", () => {
  it("a code is spent by its first presentation, and the token it gives is checked until it expires", () => {
    const { c, grants } = store()
    const minted = grants.mintCode()!
    expect(minted.expiresInMs).toBe(GRANT_CODE_TTL_MS)
    const first = grants.exchange(minted.code)
    expect(first).toMatchObject({ ok: true, expiresInMs: GRANT_TOKEN_TTL_MS })
    if (!first.ok) throw new Error("unreachable")
    expect(grants.exchange(minted.code)).toEqual({ ok: false, error: "grant_code_used" })
    expect(grants.check(first.token)).toBe("ok")
    c.advance(GRANT_TOKEN_TTL_MS - 1)
    expect(grants.check(first.token)).toBe("ok")
    c.advance(1)
    expect(grants.check(first.token)).toBe("grant_expired")
  })

  it("a late code is expired, never exchanged; one that never existed, or of another shape, is invalid", () => {
    const { c, grants } = store()
    const { code } = grants.mintCode()!
    c.advance(GRANT_CODE_TTL_MS)
    expect(grants.exchange(code)).toEqual({ ok: false, error: "grant_code_expired" })
    for (const bad of ["", "x", `arc_${"A".repeat(43)}`, `${code}x`, ` ${code}`, code.toUpperCase()]) {
      expect(grants.exchange(bad), JSON.stringify(bad)).toEqual({ ok: false, error: "grant_code_invalid" })
    }
  })

  it("a code is not a token and a token is not a code", () => {
    const { grants } = store()
    const { code } = grants.mintCode()!
    expect(grants.check(code)).toBe("grant_invalid")
    const done = grants.exchange(code)
    if (!done.ok) throw new Error("unreachable")
    expect(grants.exchange(done.token)).toEqual({ ok: false, error: "grant_code_invalid" })
    expect(grants.check("")).toBe("grant_invalid")
    expect(grants.check(`art_${"A".repeat(43)}`)).toBe("grant_invalid")
  })

  it("two presentations of one code at once: exactly one gets a token", async () => {
    const { grants } = store()
    const { code } = grants.mintCode()!
    const answers = await Promise.all(Array.from({ length: 8 }, async () => grants.exchange(code)))
    expect(answers.filter(a => a.ok)).toHaveLength(1)
    expect(answers.filter(a => !a.ok).every(a => !a.ok && a.error === "grant_code_used")).toBe(true)
  })

  it("is capped: no more than eight codes alive (a spent one counts until it would have expired), the oldest of eight tokens leaves for a ninth", () => {
    const { c, grants } = store()
    const codes = Array.from({ length: GRANT_MAX_CODES }, () => grants.mintCode()!.code)
    expect(grants.mintCode()).toBeUndefined()
    grants.exchange(codes[0]!)
    expect(grants.mintCode()).toBeUndefined()
    const tokens: string[] = []
    // Nine tokens, a minute apart: all younger than 15 minutes, so only the cap can drop one.
    for (let i = 0; i <= GRANT_MAX_TOKENS; i++) {
      c.advance(GRANT_CODE_TTL_MS)
      const e = grants.exchange(grants.mintCode()!.code)
      if (e.ok) tokens.push(e.token)
    }
    expect(tokens.length).toBe(GRANT_MAX_TOKENS + 1)
    expect(grants.check(tokens[0]!)).toBe("grant_invalid")
    for (const t of tokens.slice(1)) expect(grants.check(t)).toBe("ok")
  })
})

interface Sent { status: number; headers: Record<string, string>; body: string }
function call(proof: CallerProof | undefined, over: { method?: string; headers?: Record<string, string> } = {}, grants = createRulesGrants()): Promise<Sent> {
  const req = { method: over.method ?? "POST", url: "/approvals/rules/grant", headers: { ...(over.headers ?? {}) } } as unknown as IncomingMessage
  const sent: Sent = { status: 0, headers: {}, body: "" }
  const res = {
    setHeader(k: string, v: string) { sent.headers[k.toLowerCase()] = v },
    writeHead(s: number, h?: Record<string, string>) { sent.status = s; for (const [k, v] of Object.entries(h ?? {})) sent.headers[k.toLowerCase()] = v; return res },
    end(b?: string) { sent.body = b ?? "" },
  } as unknown as ServerResponse
  const run = () => handleRulesGrantMint(req, res, grants)
  return (proof === undefined ? run() : Promise.resolve(runWithProof({ current: () => proof }, run))).then(() => sent)
}

describe("the route that gives a code", () => {
  it("gives one to the operator's proof, with no-store, and to nobody else", async () => {
    const ok = await call({ kind: "operator" })
    expect(ok.status).toBe(200)
    expect(ok.headers["cache-control"]).toBe("no-store")
    expect(JSON.parse(ok.body)).toMatchObject({ ok: true, code: expect.stringMatching(/^arc_[A-Za-z0-9_-]{43}$/), expiresInSeconds: 60 })
    const others: Array<[string, CallerProof | undefined]> = [
      ["a session", { kind: "session", sessionId: "sess_x" }],
      ["a scope", { kind: "scope" }],
      ["a paired device", { kind: "paired", origin: "paired:x" }],
      ["a claim", { kind: "claim", claimedSessionId: "sess_x" }],
      ["an anonymous call", { kind: "anonymous" }],
      ["an invalid operator proof", { kind: "invalid", of: "operator-proof" }],
      ["an invalid session token", { kind: "invalid", of: "session-token" }],
      ["no proof context at all", undefined],
    ]
    for (const [name, proof] of others) {
      const a = await call(proof)
      expect(a.status, name).toBe(403)
      expect(a.headers["cache-control"], name).toBe("no-store")
      expect(a.body, name).not.toMatch(/arc_/)
    }
  })

  it("refuses the operator's proof when the request carries an Origin or an app call token, and any method but POST", async () => {
    const refusedHeaders: Array<Record<string, string>> = [{ origin: "http://127.0.0.1:1" }, { origin: "null" }, { origin: "" }, { [APP_CALL_TOKEN_HEADER]: "x" }]
    for (const headers of refusedHeaders) {
      const a = await call({ kind: "operator" }, { headers })
      expect(a.status, JSON.stringify(headers)).toBe(403)
      expect(a.body).not.toMatch(/arc_/)
    }
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) expect((await call({ kind: "operator" }, { method })).status, method).toBe(405)
  })

  it("is refused, and nothing is given, once eight codes are waiting", async () => {
    const grants = createRulesGrants()
    for (let i = 0; i < GRANT_MAX_CODES; i++) expect((await call({ kind: "operator" }, {}, grants)).status).toBe(200)
    const a = await call({ kind: "operator" }, {}, grants)
    expect(a.status).toBe(429)
    expect(a.body).not.toMatch(/arc_/)
  })
})
