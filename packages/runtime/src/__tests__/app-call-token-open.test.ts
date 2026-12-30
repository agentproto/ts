/**
 * `POST /approvals` with a call token, through a real server: what the token proves is written on the request,
 * a token that is false, ended, expired or another app's opens nothing, a contradicting body is refused, and
 * every combination of rule, token and session opens at most one request with one effect.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { clearCallTokens, mintCallToken, APP_CALL_MAX_REQUESTS, APP_CALL_TOKEN_HEADER } from "../approvals/app-calls/tokens.js"
import { createCallGate } from "../approvals/call-gate/gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import type { GateCall } from "../approvals/call-gate/types.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import type { RulesInput } from "../approvals/rules/types.js"
import { createRuntimeEvents } from "../events.js"
import { startHttpServer } from "../http/http-server.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { openAnswering } from "./helpers/open-answering.js"

const APP = "@example/notes"
const TARGET = "app:@example/notes/send"
const none: RulesInput = { sealed: { state: "absent" }, unsealed: { state: "absent" } }
const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })

let home: string
/** What the installed app's manifest declares: the engine reads it the way the daemon wires it (`appManifest`). */
const DECLARED = { categories: { "send-draft": "outbound" as const }, controls: ["send-draft"] }
let rules: RulesInput

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

const operatorsOfSessions: Record<string, string> = { sess_a: "operator:writer", sess_ed: "operator:editor" }

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "app-call-open-"))
  rules = none
  clearCallTokens()
  installCallGate(createCallGate({
    loadRules: async () => ({ input: rules, sealMissing: false }),
    chainOf: id => ({ agent: id !== undefined && operatorsOfSessions[id] ? { operator: operatorsOfSessions[id]! } : {}, launchers: [] }),
    attestedOperatorOf: id => (id !== undefined ? operatorsOfSessions[id] : undefined),
    findApprovalForCall: () => undefined,
  }))
  openAnswering()
})
afterEach(() => {
  installCallGate(undefined)
  clearCallTokens()
  rmSync(home, { recursive: true, force: true })
})

async function withServer(fn: (base: string, engine: ApprovalsEngine) => Promise<void>, engineOpts: Partial<Parameters<typeof createApprovalsEngine>[0]> = {}): Promise<void> {
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(home, "sessions") })
  const engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL], appManifest: id => (id === APP ? DECLARED : undefined), ...engineOpts })
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    mcpServerFactory: async () => new McpServer({ name: "main", version: "0" }),
    conversations: { async open() {}, async appendTurn() {}, async read() { return { meta: {} as never, turns: [] } }, async list() { return [] }, pathFor: (id: string) => id },
    events: createRuntimeEvents(),
    heartbeat: { start() {}, stop() {}, async fireNow() {} },
    sessions: registry,
    approvals: engine,
    meta: { workspace: process.cwd(), registered: [] },
  })
  try {
    await fn(`http://127.0.0.1:${port}`, engine)
  } finally {
    await http.stop()
    engine.dispose()
    registry.shutdown()
  }
}

const gateCall = (): GateCall => ({ site: "app", target: TARGET, payload: { n: 1 }, sessionId: "sess_a", declaredDefault: "always", mutates: true })
const mint = (over: Partial<Parameters<typeof mintCallToken>[0]> = {}) =>
  mintCallToken({ appId: APP, toolId: "send", sessionId: "sess_a", sessionProved: true, gateCall: gateCall(), ...over })

let n = 0
const body = (extra: Record<string, unknown> = {}) => ({ kind: "send-draft", title: `Send draft ${++n}`, payload: { draft: n }, ...extra })
type Reply = { status: number; json: Record<string, unknown> }
async function open(base: string, token: string | undefined, b: Record<string, unknown> = body(), headers: Record<string, string> = {}): Promise<Reply> {
  const res = await fetch(`${base}/approvals`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token !== undefined ? { [APP_CALL_TOKEN_HEADER]: token } : {}), ...headers },
    body: JSON.stringify(b),
  })
  return { status: res.status, json: (await res.json()) as Record<string, unknown> }
}

describe("without the header, POST /approvals is what it was", () => {
  it("opens the operator's request, unattested, with no attestation block", async () => {
    await withServer(async (base, engine) => {
      const r = await open(base, undefined, body({ appId: APP }))
      expect(r.status).toBe(201)
      expect(r.json).toMatchObject({ requestedBy: { operator: true } })
      expect(r.json.attestation).toBeUndefined()
      expect(engine.list().length).toBe(1)
    })
  })
})

describe("the token", () => {
  const cases: Array<[string, () => string | undefined, number, string]> = [
    ["a good one", () => mint().token, 201, ""],
    ["a made-up one", () => `apct_${"Q".repeat(43)}`, 403, "app_call_unknown"],
    ["a malformed one", () => "nope", 403, "app_call_malformed"],
    ["one whose call ended", () => { const m = mint(); m.end(); return m.token }, 403, "app_call_unknown"],
    ["one that expired", () => mint({ timeoutMs: 1, now: 0 }).token, 403, "app_call_expired"],
    ["one of an app that died with the daemon restart", () => { const t = mint().token; clearCallTokens(); return t }, 403, "app_call_unknown"],
  ]
  it.each(cases)("%s", async (_name, get, status, error) => {
    await withServer(async (base, engine) => {
      const r = await open(base, get())
      expect(r.status).toBe(status)
      if (error) expect(r.json.error).toBe(error)
      expect(engine.list().length).toBe(status === 201 ? 1 : 0)
    })
  })

  it("is not served to a forwarded request", async () => {
    await withServer(async (base, engine) => {
      const r = await open(base, mint().token, body(), { "x-forwarded-for": "203.0.113.4" })
      expect(r).toMatchObject({ status: 403, json: { error: "app_call_not_local" } })
      expect(engine.list().length).toBe(0)
    })
  })
})

describe("the rule read when the request opens", () => {
  const allow = () => sealed({ defaults: { rules: { [TARGET]: "allow" } } })
  const ask = () => sealed({ defaults: { rules: { [TARGET]: { decision: "ask", approver: ["owner"] } } } })
  const deny = () => sealed({ defaults: { rules: { [TARGET]: "deny" } } })
  const table: Array<[string, () => RulesInput, boolean | "ordinary", number, string]> = [
    ["no rule", () => none, false, 201, ""],
    ["allow", allow, false, 201, ""],
    ["ask", ask, false, 201, ""],
    ["deny", deny, false, 403, "rule_denied"],
    ["deny lifted by a person for this call (exception)", deny, true, 201, ""],
    ["deny that appeared after an ordinary yes launched the call", deny, "ordinary", 403, "rule_denied"],
  ]
  it.each(table)("%s", async (_name, setRules, lifted, status, error) => {
    rules = setRules()
    await withServer(async (base, engine) => {
      const r = await open(base, mint({ ...(lifted === true ? { approvalId: "apr_exception", approvalException: true } : lifted === "ordinary" ? { approvalId: "apr_yes" } : {}) }).token)
      expect(r.status).toBe(status)
      if (error) expect(r.json.error).toBe(error)
      expect(engine.list().length).toBe(status === 201 ? 1 : 0)
    })
  })

  it("an ask rule's answerers and rule are written on the request", async () => {
    rules = ask()
    await withServer(async (base) => {
      const r = await open(base, mint().token, body({ target: TARGET }))
      expect(r.json.policyRuleId).toBeTruthy()
    })
  })

  it("a rule that turned into deny after the launch stops the next request", async () => {
    await withServer(async (base, engine) => {
      const { token } = mint()
      expect((await open(base, token)).status).toBe(201)
      rules = deny()
      expect((await open(base, token)).status).toBe(403)
      expect(engine.list().length).toBe(1)
    })
  })
})

describe("the session", () => {
  it("a proved session is the requester and is named", async () => {
    await withServer(async (base, engine) => {
      const r = await open(base, mint({ sessionProved: true }).token)
      expect(r.status).toBe(201)
      expect(r.json).toMatchObject({ requestedBy: { sessionId: "sess_a" }, originSessionId: "sess_a", attestation: { app: "verified", session: { proved: true, id: "sess_a" } } })
      expect(engine.list().length).toBe(1)
    })
  })

  it("a declared session is not the requester, is not named as proved, and wake is not applied", async () => {
    await withServer(async (base) => {
      const r = await open(base, mint({ sessionProved: false }).token, body({ wake: { sessionId: "sess_a" } }))
      expect(r.status).toBe(201)
      expect(r.json).toMatchObject({ requestedBy: { operator: true }, attestation: { app: "verified", session: { proved: false } }, wakeIgnored: { reason: "unproven_session" } })
      expect(JSON.stringify(r.json.attestation)).not.toContain("sess_a")
      expect(r.json.wake).toBeUndefined()
    })
  })

  it("a declared session is held to the same shape: another id is refused, its own id or true is ignored", async () => {
    await withServer(async (base, engine) => {
      const { token } = mint({ sessionProved: false })
      expect(await open(base, token, body({ wake: { sessionId: "sess_other" } }))).toMatchObject({ status: 403, json: { error: "app_call_mismatch" } })
      expect(await open(base, token, body({ wake: { agent: "someone" } }))).toMatchObject({ status: 403, json: { error: "app_call_mismatch" } })
      expect((await open(base, token, body({ wake: true }))).json).toMatchObject({ wakeIgnored: { reason: "unproven_session" } })
      expect((await open(base, token, body({ wake: { sessionId: "sess_a" } }))).json).toMatchObject({ wakeIgnored: { reason: "unproven_session" } })
      expect(engine.list().length).toBe(2)
    })
  })

  it("a token with no session, or an object without a text sessionId, never matches wake", async () => {
    await withServer(async (base, engine) => {
      const { token } = mintCallToken({ appId: APP, toolId: "send", sessionProved: false })
      expect(await open(base, token, body({ wake: {} }))).toMatchObject({ status: 403, json: { error: "app_call_mismatch" } })
      expect(await open(base, token, body({ wake: { sessionId: 7 } }))).toMatchObject({ status: 403 })
      const proved = mint({ sessionProved: true }).token
      expect(await open(base, proved, body({ wake: {} }))).toMatchObject({ status: 403 })
      expect(engine.list().length).toBe(0)
    })
  })

  it("wake may name only the session of the call", async () => {
    await withServer(async (base, engine) => {
      const { token } = mint({ sessionProved: true })
      expect((await open(base, token, body({ wake: { sessionId: "sess_other" } }))).json.error).toBe("app_call_mismatch")
      expect((await open(base, token, body({ wake: { agent: "someone" } }))).json.error).toBe("app_call_mismatch")
      expect((await open(base, token, body({ wake: { sessionId: "sess_a" } }))).status).toBe(201)
      expect((await open(base, token, body({ wake: false }))).status).toBe(201)
      expect(engine.list().length).toBe(2)
    })
  })
})

describe("a body that contradicts the token", () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["another app's id", { appId: "@example/other" }, "app_call_mismatch"],
    ["another session as origin", { originSessionId: "sess_other" }, "app_call_mismatch"],
    ["a target of another app", { target: "app:@example/other/send" }, "target_app_mismatch"],
    ["a requestable target of the daemon", { target: "action:pull-request:merge", payload: {} }, ""],
    ["a field only the daemon writes", { policyRuleIds: ["x"] }, "field_not_allowed"],
    ["a daemon-written control", { control: "service" }, "field_not_allowed"],
  ]
  it.each(cases)("%s is refused and opens nothing", async (_name, extra, error) => {
    await withServer(async (base, engine) => {
      const r = await open(base, mint().token, body(extra))
      expect(r.status).toBeGreaterThanOrEqual(400)
      if (error) expect(r.json.error).toBe(error)
      expect(engine.list().length).toBe(0)
    })
  })

  it("its own id, its own session and an own-app target are fine", async () => {
    await withServer(async (base) => {
      const r = await open(base, mint().token, body({ appId: APP, originSessionId: "sess_a", target: TARGET }))
      expect(r.status).toBe(201)
      expect(r.json.target).toBe(TARGET)
    })
  })
})

describe("the manifest's declarations", () => {
  it("with a block, an undeclared kind or target is refused; a declared one is attested and its control is read", async () => {
    await withServer(async (base, engine) => {
      const { token } = mint({ declared: DECLARED })
      const refused = await open(base, token, body({ kind: "wipe-everything" }))
      expect(refused).toMatchObject({ status: 403, json: { error: "app_call_undeclared" } })
      expect(engine.list().length).toBe(0)
      const ok = await open(base, token)
      expect(ok.status).toBe(201)
      expect(ok.json).toMatchObject({ category: "outbound", categoryVerified: true, control: "service", source: { type: "app", id: APP, verified: true } })
    })
  })

  it("without a block, the scope of the app is enough", async () => {
    await withServer(async (base) => {
      const r = await open(base, mint().token, body({ kind: "anything-the-app-says" }))
      expect(r.status).toBe(201)
    })
  })
})

describe("the ceiling of requests per call", () => {
  it(`opens ${APP_CALL_MAX_REQUESTS} at most, and a repeat of an open request is free`, async () => {
    await withServer(async (base, engine) => {
      const { token } = mint()
      const same = body()
      for (let i = 0; i < 8; i++) expect((await open(base, token, same)).status).toBe(201)
      expect(engine.list().length).toBe(1)
      for (let i = 0; i < APP_CALL_MAX_REQUESTS - 1; i++) expect((await open(base, token)).status).toBe(201)
      expect((await open(base, token)).status).toBe(429)
      expect(engine.list().length).toBe(APP_CALL_MAX_REQUESTS)
      // At the ceiling nothing more is opened; the repeats made before it took no place.
      expect((await open(base, token, same)).status).toBe(429)
    })
  })

  it("two openings at once never pass the ceiling", async () => {
    await withServer(async (base, engine) => {
      const { token } = mint()
      const replies = await Promise.all(Array.from({ length: 12 }, () => open(base, token)))
      expect(replies.filter(r => r.status === 201).length).toBe(APP_CALL_MAX_REQUESTS)
      expect(replies.filter(r => r.status === 429).length).toBe(12 - APP_CALL_MAX_REQUESTS)
      expect(engine.list().length).toBe(APP_CALL_MAX_REQUESTS)
    })
  })
})

const decide = (engine: ApprovalsEngine, id: string, verdict: "approve" | "deny" = "approve") =>
  engine.decideByChannel(id, verdict, WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test" })

async function consume(base: string, id: string, payload: unknown, token?: string): Promise<Reply> {
  const res = await fetch(`${base}/approvals/${id}/consume`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token !== undefined ? { [APP_CALL_TOKEN_HEADER]: token } : {}) },
    body: JSON.stringify({ payload }),
  })
  return { status: res.status, json: (await res.json()) as Record<string, unknown> }
}

describe("consuming a yes with the call token", () => {
  it("without the header a proved session's request is not the operator's to consume (the reason the header exists)", async () => {
    await withServer(async (base, engine) => {
      const opened = await open(base, mint().token, body({ payload: { n: 1 } }))
      await decide(engine, opened.json.id as string)
      expect(await consume(base, opened.json.id as string, { n: 1 })).toMatchObject({ status: 403, json: { error: "not_requester" } })
    })
  })

  it("the app consumes it in a LATER call of the same session, once, and only with the content that was approved", async () => {
    await withServer(async (base, engine) => {
      const first = await open(base, mint().token, body({ payload: { n: 1 } }))
      const second = await open(base, mint().token, body({ payload: { n: 2 } }))
      await decide(engine, first.json.id as string)
      await decide(engine, second.json.id as string)
      const later = mint().token // a new call of the same session, a new token
      expect(await consume(base, second.json.id as string, { n: 999 }, later)).toMatchObject({ status: 400, json: { error: "payload_mismatch" } })
      expect(await consume(base, first.json.id as string, { n: 1 }, later)).toMatchObject({ status: 200, json: { status: "consumed", consumedBy: { sessionId: "sess_a" } } })
      expect(await consume(base, first.json.id as string, { n: 1 }, later)).toMatchObject({ status: 409, json: { error: "approval_already_consumed" } })
      expect(await consume(base, second.json.id as string, { n: 2 }, later)).toMatchObject({ status: 200 })
    })
  })

  it("another session, another app, a false or ended token, or an unproved session do not consume it", async () => {
    await withServer(async (base, engine) => {
      const opened = await open(base, mint().token, body({ payload: { n: 1 } }))
      const id = opened.json.id as string
      await decide(engine, id)
      const ended = mint(); ended.end()
      const refused: Array<[string, string, number, string]> = [
        ["another session", mint({ sessionId: "sess_b" }).token, 403, "not_requester"],
        ["a session only declared", mint({ sessionProved: false }).token, 403, "not_requester"],
        ["another app", mint({ appId: "@example/other" }).token, 403, "app_call_mismatch"],
        ["a made-up token", `apct_${"R".repeat(43)}`, 403, "app_call_unknown"],
        ["an ended token", ended.token, 403, "app_call_unknown"],
      ]
      for (const [name, token, status, error] of refused) expect(await consume(base, id, { n: 1 }, token), name).toMatchObject({ status, json: { error } })
      expect(engine.get(id)?.status).toBe("approved")
      expect(await consume(base, id, { n: 1 }, mint().token)).toMatchObject({ status: 200 })
    })
  })

  it("two sessions of the same operator: the second cannot consume the first one's request, the first still can", async () => {
    const operatorOfSession = (id: string) => (id === "sess_a" || id === "sess_b" ? "operator:writer" : undefined)
    await withServer(async (base, engine) => {
      const opened = await open(base, mint().token, body({ payload: { n: 1 } }))
      const id = opened.json.id as string
      await decide(engine, id)
      expect(await consume(base, id, { n: 1 }, mint({ sessionId: "sess_b" }).token)).toMatchObject({ status: 403, json: { error: "not_requester" } })
      expect(await consume(base, id, { n: 1 }, mint({ sessionId: "sess_b", sessionProved: false }).token)).toMatchObject({ status: 403 })
      expect(engine.get(id)).toMatchObject({ status: "approved" })
      expect(engine.get(id)?.consumedBy).toBeUndefined()
      expect(await consume(base, id, { n: 1 }, mint().token)).toMatchObject({ status: 200, json: { consumedBy: { sessionId: "sess_a" } } })
    }, { operatorOfSession } as never)
  })

  it("a declared session's token does not consume a proved session's request", async () => {
    await withServer(async (base, engine) => {
      const opened = await open(base, mint().token, body({ payload: { n: 1 } }))
      await decide(engine, opened.json.id as string)
      expect(await consume(base, opened.json.id as string, { n: 1 }, mint({ sessionProved: false }).token)).toMatchObject({ status: 403 })
      expect(engine.get(opened.json.id as string)?.status).toBe("approved")
    })
  })

  it("an operator's request (session only declared) is consumed with an unproved token, as before", async () => {
    await withServer(async (base, engine) => {
      const opened = await open(base, mint({ sessionProved: false }).token, body({ payload: { n: 1 } }))
      await decide(engine, opened.json.id as string)
      expect(await consume(base, opened.json.id as string, { n: 1 }, mint({ sessionProved: false }).token)).toMatchObject({ status: 200 })
    })
  })

  it("an unknown request is a 404, and a request of no app is another app's", async () => {
    await withServer(async (base, engine) => {
      expect(await consume(base, "apr_nope", {}, mint().token)).toMatchObject({ status: 404 })
      const free = engine.request({ kind: "free", title: "Free", preview: {}, payload: { n: 1 } }, { operator: true })
      await decide(engine, free.id)
      expect(await consume(base, free.id, { n: 1 }, mint().token)).toMatchObject({ status: 403, json: { error: "app_call_mismatch" } })
    })
  })

  it("the operator still withdraws a proved session's request (cancel is unchanged)", async () => {
    await withServer(async (base, engine) => {
      const opened = await open(base, mint().token)
      const res = await fetch(`${base}/approvals/${opened.json.id as string}/cancel`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
      expect(res.status).toBe(200)
      expect(engine.get(opened.json.id as string)?.status).toBe("cancelled")
    })
  })
})

describe("who is woken", () => {
  const rows: Array<[string, unknown, unknown]> = [
    ["absent", undefined, undefined],
    ["false", false, undefined],
    ["true", true, { sessionId: "sess_a" }],
    ["its own id", { sessionId: "sess_a" }, { sessionId: "sess_a" }],
  ]
  it.each(rows)("wake %s", async (_name, asked, woken) => {
    await withServer(async (base) => {
      const r = await open(base, mint().token, body(asked === undefined ? {} : { wake: asked }))
      expect(r.status).toBe(201)
      expect(r.json.wake).toEqual(woken)
    })
  })
})

describe("a content a person already refused", () => {
  it("is refused again for a proved session, with the code and the id of the refusal", async () => {
    await withServer(async (base, engine) => {
      const same = body({ payload: { n: 7 } })
      const first = await open(base, mint().token, same)
      await decide(engine, first.json.id as string, "deny")
      const again = await open(base, mint().token, same)
      expect(again).toMatchObject({ status: 403, json: { error: "refused_content", refusedRequestId: first.json.id } })
      expect(engine.list().length).toBe(1)
    })
  })

  it("keeps today's behaviour for a session that was only declared", async () => {
    await withServer(async (base, engine) => {
      const same = body({ payload: { n: 8 } })
      const first = await open(base, mint({ sessionProved: false }).token, same)
      await decide(engine, first.json.id as string, "deny")
      expect((await open(base, mint({ sessionProved: false }).token, same)).status).toBe(201)
    })
  })
})

describe("a request aimed at another tool of the app answers to THAT tool's rules", () => {
  const A = "app:@example/notes/send_request"
  const B = "app:@example/notes/send"
  const SESSIONS: Record<string, string> = { sess_a: "operator:writer", sess_ed: "operator:editor" }
  const asker = { operatorOfSession: (id: string) => SESSIONS[id], owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c: unknown, actor: string | undefined) => actor === "owner" }, resolveDelegation: (operator: string) => (operator === "operator:editor" ? { id: "g_editor" } : undefined), delegationHolders: async () => [{ operator: "operator:editor" }] }
  const ruleBlock = (a: unknown, b?: unknown) => sealed({ defaults: { rules: { [A]: a, ...(b !== undefined ? { [B]: b } : {}) } } })
  const askEditor = { decision: "ask", approver: ["operator://editor"] }
  const askOwner = { decision: "ask", approver: ["owner"] }
  const mintA = (over: Partial<Parameters<typeof mintCallToken>[0]> = {}) =>
    mintCallToken({ appId: APP, toolId: "send_request", sessionId: "sess_a", sessionProved: true, gateCall: { site: "app", target: A, payload: { n: 1 }, sessionId: "sess_a", declaredDefault: "always", mutates: true }, ...over })

  it("a delegate accepted for A cannot answer a request about B that the rules keep for the owner", async () => {
    rules = ruleBlock(askEditor, askOwner)
    await withServer(async (base, engine) => {
      const r = await open(base, mintA().token, body({ target: B }))
      expect(r.status).toBe(201)
      expect(engine.get(r.json.id as string)).toMatchObject({ pendingResponder: "owner" })
      await expect(engine.decideByDelegate(r.json.id as string, { operator: "operator:editor", sessionId: "sess_ed" }, "approve")).rejects.toThrow()
      expect(engine.get(r.json.id as string)?.status).toBe("pending")
      // The ids on the record are B's own, so a later call of B can recognise it.
      expect((r.json.policyRuleIds as string[] | undefined)?.every(id => id.includes(B))).toBe(true)
    }, asker)
  })

  it("the request about A itself still answers to A's rule (the delegate may answer)", async () => {
    rules = ruleBlock(askEditor, askOwner)
    await withServer(async (base, engine) => {
      const r = await open(base, mintA().token, body({ target: A }))
      expect(engine.get(r.json.id as string)).toMatchObject({ pendingResponder: "operator://editor" })
    }, asker)
  })

  it("a deny on B refuses the request even when an exception lifted A's own deny", async () => {
    rules = ruleBlock("deny", "deny")
    await withServer(async (base, engine) => {
      const r = await open(base, mintA({ approvalId: "apr_exception", approvalException: true }).token, body({ target: B }))
      expect(r).toMatchObject({ status: 403, json: { error: "rule_denied" } })
      expect(engine.list().length).toBe(0)
    }, asker)
  })

  it("A's deny, lifted by an exception, does not stop a request about B that B's rule allows to be asked", async () => {
    rules = ruleBlock("deny", askOwner)
    await withServer(async (base) => {
      expect((await open(base, mintA({ approvalId: "apr_exception", approvalException: true }).token, body({ target: B }))).status).toBe(201)
      // Without the exception A's deny still stops everything the call asks, as before.
      expect((await open(base, mintA().token, body({ target: B }))).status).toBe(403)
    }, asker)
  })

  it("no rule on B: nothing is taken from A, the owner's ordinary circuit", async () => {
    rules = ruleBlock(askEditor)
    await withServer(async (base, engine) => {
      const r = await open(base, mintA().token, body({ target: B }))
      expect(r.status).toBe(201)
      expect(r.json.policyRuleIds).toBeUndefined()
      expect(engine.get(r.json.id as string)?.pendingResponder).not.toBe("operator://editor")
      await expect(engine.decideByDelegate(r.json.id as string, { operator: "operator:editor", sessionId: "sess_ed" }, "approve")).rejects.toThrow()
    }, asker)
  })

  it("a request with no target takes no responder and no rule id from A", async () => {
    rules = ruleBlock(askEditor)
    await withServer(async (base, engine) => {
      const r = await open(base, mintA().token, body())
      expect(r.status).toBe(201)
      expect(r.json.policyRuleIds).toBeUndefined()
      expect(engine.get(r.json.id as string)?.pendingResponder).not.toBe("operator://editor")
    }, asker)
  })
})

describe("a token that ends while the rules are read", () => {
  it("opens nothing and answers with the real code, not a limit", async () => {
    const m = mint()
    const slow = { check: async () => { m.end(); return { kind: "path" as const, operationId: "op_x", reports: [] } } } as never
    await withServer(async (_base, engine) => {
      const { openWithCallToken } = await import("../approvals/app-calls/open.js")
      const r = await openWithCallToken(m.token, body(), engine, slow)
      expect(r).toMatchObject({ status: 403, body: { error: "app_call_unknown" } })
      expect(engine.list().length).toBe(0)
    })
  })
})

describe("the plain consume route and a held approval", () => {
  it("POST /approvals/:id/consume without the token is refused; the right token passes once", async () => {
    await withServer(async (base, engine) => {
      const opened = await open(base, mint().token, body({ payload: { n: 1 } }))
      const id = opened.json.id as string
      await decide(engine, id)
      expect(engine.reserveGranted(id, "sess_a", () => true)).toBe(true)
      expect(await consume(base, id, { n: 1 })).toMatchObject({ status: 403 })
      expect(await consume(base, id, { n: 1 }, mint().token)).toMatchObject({ status: 403, json: { error: "approval_reserved" } })
      expect(engine.get(id)?.status).toBe("approved")
      expect(await consume(base, id, { n: 1 }, mint({ reservedApprovalId: id }).token)).toMatchObject({ status: 200 })
      expect(await consume(base, id, { n: 1 }, mint({ reservedApprovalId: id }).token)).toMatchObject({ status: 409 })
    })
  })
})
