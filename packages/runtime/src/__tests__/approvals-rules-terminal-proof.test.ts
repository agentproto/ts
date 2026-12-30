/**
 * The terminal answer through a real HTTP server, with the operator's credential signed over the body as the command signs it (`operatorCredentialHeaders`).
 * The other route tests give the route a proof directly; this one makes the daemon judge it, which it can only do after the body was read.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { createSessionEventBus } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { applyRulesChange, settleRulesChange, registerRulesProposeTool } from "../approvals/rules-change/index.js"
import { handleRulesRequest, RULES_REQUEST_PATH } from "../approvals/rules-change/confirm-route.js"
import { readRulesSeal } from "../approvals/rules/seal.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../operator-proof/client.js"
import { withRequestProof } from "../operator-proof/request.js"
import { HTTP_RESERVED_ROUTES, httpReservedActOf } from "../operator-proof/http-routes.js"
import { resetReservedActCounts } from "../operator-proof/reserved-acts.js"

const SESSIONS: Record<string, { operator?: string }> = { sess_w: { operator: "operator:writer" }, sess_x: { operator: "operator:other" } }
const DENY = { defaults: { rules: { "app:crm/merge": "deny" } } }

let home: string
let prev: string | undefined
let configPath: string
let engine: ApprovalsEngine
let server: Server

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "rules-terminal-proof-"))
  configPath = join(home, "config.json")
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  resetReservedActCounts()
  engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: createSessionEventBus(),
    channels: [WEB_CLICK_CHANNEL],
    operatorOfSession: id => SESSIONS[id]?.operator,
    rulesChange: {
      apply: (record, payload, proof) => applyRulesChange({ stateDir: home, configPath }, record, payload, proof),
      settle: (record, payload) => settleRulesChange({ stateDir: home, configPath }, record, payload),
    },
  })
  server = createServer(withRequestProof((req, res) => {
    const path = (req.url ?? "").split("?")[0] ?? ""
    void handleRulesRequest(req, res, path, engine).then(handled => { if (!handled) { res.writeHead(404); res.end("{}") } })
  }))
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
})
afterEach(async () => {
  engine.dispose()
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  await new Promise<void>(r => server.close(() => r()))
  rmSync(home, { recursive: true, force: true })
})

const port = (): number => (server.address() as AddressInfo).port

/** One request is open per identity: a second one is opened by another session, with another operator. */
async function propose(session = "sess_w"): Promise<string> {
  const mcp = new McpServer({ name: "t", version: "1" })
  registerRulesProposeTool(mcp, { engine, callerSessionId: session, operatorOf: id => SESSIONS[id]?.operator, stateDir: () => home, configPath })
  const client = new Client({ name: "c", version: "1" })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([mcp.connect(a), client.connect(b)])
  const out = await client.callTool({ name: "approval_rules_propose", arguments: { rules: DENY } })
  const id = (JSON.parse((out.content as Array<{ text: string }>)[0]!.text) as { id?: unknown }).id
  if (typeof id !== "string") throw new Error("the proposal opened no request")
  return id
}

/** A call as the command makes it: signed over the exact method, address and body. `signedBody` signs another body than the one sent. */
async function call(method: "GET" | "POST", path: string, body?: unknown, over: { signedBody?: unknown; signedPath?: string; unsigned?: true } = {}): Promise<{ status: number; body: any }> {
  const text = body === undefined ? undefined : JSON.stringify(body)
  const signed = over.unsigned ? {} : operatorCredentialHeaders({ url: `http://127.0.0.1:${port()}${over.signedPath ?? path}`, method, body: over.signedBody === undefined ? text : JSON.stringify(over.signedBody), env: {} })
  const res = await fetch(`http://127.0.0.1:${port()}${path}`, { method, ...(text !== undefined ? { body: text, headers: { ...signed, "content-type": "application/json" } } : { headers: signed }) })
  return { status: res.status, body: await res.json().catch(() => undefined) }
}

describe("the confirmation route, with the operator's credential signed over the body", () => {
  it("reads the request with a signed GET", async () => {
    const id = await propose()
    const r = await call("GET", `/approvals/rules/request/${id}`)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ id, status: "pending" })
  })
  it("refuses a request, signed over the body, with a POST", async () => {
    const id = await propose()
    const r = await call("POST", `/approvals/rules/request/${id}/decision`, { decision: "deny" })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ ok: true, status: "denied" })
    expect(engine.get(id)?.status).toBe("denied")
    expect(readRulesSeal(home).kind).toBe("absent")
  })
  it("approves with the displayed hash, signed over the body, and the rules are written", async () => {
    const id = await propose()
    const shown = await call("GET", `/approvals/rules/request/${id}`)
    const r = await call("POST", `/approvals/rules/request/${id}/decision`, { decision: "approve", hash: shown.body.payloadHash })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ ok: true, status: "approved", outcome: { applied: true } })
    expect(readRulesSeal(home).kind).not.toBe("absent")
  })
  it("answers nothing when the credential was signed over another body, or when there is none", async () => {
    const id = await propose()
    const path = `/approvals/rules/request/${id}/decision`
    expect((await call("POST", path, { decision: "deny" }, { signedBody: { decision: "approve" } })).status).toBe(403)
    expect((await call("POST", path, { decision: "deny" }, { unsigned: true })).status).toBe(403)
    expect(engine.get(id)?.status).toBe("pending")
  })
  it("answers nothing when the credential was signed for another request", async () => {
    const id = await propose()
    const other = await propose("sess_x")
    const r = await call("POST", `/approvals/rules/request/${id}/decision`, { decision: "deny" }, { signedPath: `/approvals/rules/request/${other}/decision` })
    expect(r.status).toBe(403)
    expect(engine.get(id)?.status).toBe("pending")
    expect(engine.get(other)?.status).toBe("pending")
  })
  it("decides nothing with a body that is too large, and tells an unproven caller 403 rather than what is wrong with the body", async () => {
    const id = await propose()
    // The gate judged the operator's proof over the whole body, so the operator is told what is wrong with it.
    const r = await call("POST", `/approvals/rules/request/${id}/decision`, { decision: "deny", pad: "x".repeat(10_000) })
    expect(r.status).toBe(400)
    expect(engine.get(id)?.status).toBe("pending")
    const none = await call("POST", `/approvals/rules/request/${id}/decision`, { decision: "deny", pad: "x".repeat(10_000) }, { unsigned: true })
    expect(none.status).toBe(403)
  })
  it("says 403, not 400 or 404, to a caller with no proof, whatever its body and its id", async () => {
    const id = await propose()
    expect((await call("POST", `/approvals/rules/request/${id}/decision`, { decision: "maybe" }, { unsigned: true })).status).toBe(403)
    expect((await call("POST", "/approvals/rules/request/apr_nobody/decision", { decision: "deny" }, { unsigned: true })).status).toBe(403)
    expect((await call("POST", "/approvals/rules/request/%E0%A4%A/decision", { decision: "deny" }, { unsigned: true })).status).toBe(403)
  })
  it("tells a signed caller what is wrong with the request, once its proof is known", async () => {
    const id = await propose()
    expect((await call("POST", `/approvals/rules/request/${id}/decision`, { decision: "maybe" })).status).toBe(400)
    expect((await call("POST", "/approvals/rules/request/apr_nobody/decision", { decision: "deny" })).status).toBe(404)
    expect((await call("POST", `/approvals/rules/request/${id}/decision`, { decision: "approve", hash: "wrong" })).status).toBe(409)
    expect(engine.get(id)?.status).toBe("pending")
  })
})

describe("the route table", () => {
  it("names this route under the approval-card act, and not as one that proves itself", () => {
    const hit = httpReservedActOf("POST", "/approvals/rules/request/apr_x/decision")
    expect(hit).toMatchObject({ label: "POST /approvals/rules/request/:id/decision", act: "approval_card_decision" })
    // Not a route that proves itself: the gate holds the body and hands it whole to the route, which judges the proof once it has read it.
    expect(hit?.proven).toBeUndefined()
    expect(HTTP_RESERVED_ROUTES.some(r => r.path.test("/approvals/rules/request/apr_x/decision"))).toBe(true)
    expect(RULES_REQUEST_PATH.test("/approvals/rules/request/apr_x/decision")).toBe(true)
  })
})
