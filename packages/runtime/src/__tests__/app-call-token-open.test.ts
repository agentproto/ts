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
import { UI_CARD_CHANNEL } from "../approvals/registry.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import type { RulesInput } from "../approvals/rules/types.js"
import { createRuntimeEvents } from "../events.js"
import { startHttpServer } from "../http/http-server.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry } from "../sessions/sessions.js"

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

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "app-call-open-"))
  rules = none
  clearCallTokens()
  installCallGate(createCallGate({
    loadRules: async () => ({ input: rules, sealMissing: false }),
    chainOf: () => ({ agent: {}, launchers: [] }),
    attestedOperatorOf: () => undefined,
    findApprovalForCall: () => undefined,
  }))
})
afterEach(() => {
  installCallGate(undefined)
  clearCallTokens()
  rmSync(home, { recursive: true, force: true })
})

async function withServer(fn: (base: string, engine: ApprovalsEngine) => Promise<void>): Promise<void> {
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(home, "sessions") })
  const engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL], appManifest: id => (id === APP ? DECLARED : undefined) })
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
  const table: Array<[string, () => RulesInput, boolean, number, string]> = [
    ["no rule", () => none, false, 201, ""],
    ["allow", allow, false, 201, ""],
    ["ask", ask, false, 201, ""],
    ["deny", deny, false, 403, "rule_denied"],
    ["deny lifted by a person for this call (exception)", deny, true, 201, ""],
  ]
  it.each(table)("%s", async (_name, setRules, lifted, status, error) => {
    rules = setRules()
    await withServer(async (base, engine) => {
      const r = await open(base, mint({ ...(lifted ? { approvalId: "apr_exception" } : {}) }).token)
      expect(r.status).toBe(status)
      if (error) expect(r.json.error).toBe(error)
      expect(engine.list().length).toBe(status === 201 ? 1 : 0)
    })
  })

  it("an ask rule's answerers and rule are written on the request", async () => {
    rules = ask()
    await withServer(async (base) => {
      const r = await open(base, mint().token)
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
  it("a proved session is the requester, is named, and is woken", async () => {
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
