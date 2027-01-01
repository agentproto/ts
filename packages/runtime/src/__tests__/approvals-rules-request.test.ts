/**
 * Opening a rules proposal by the operator's route, through a real HTTP server and the operator's credential signed as the command signs it.
 * Every operator, target and value is invented.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, request as httpRequest, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { createSessionEventBus } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { handleApprovals } from "../approvals/http.js"
import { applyRulesChange, settleRulesChange } from "../approvals/rules-change/index.js"
import { createHumanProof } from "../approvals/rules/human-proof.js"
import { readRulesSeal, sealRules } from "../approvals/rules/seal.js"
import { APP_CALL_TOKEN_HEADER } from "../approvals/app-calls/tokens.js"
import { APP_DEVICE_HEADER } from "../apps/device-grant/shared.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../operator-proof/client.js"
import { withRequestProof } from "../operator-proof/request.js"
import { httpReservedActOf } from "../operator-proof/http-routes.js"
import { resetReservedActCounts } from "../operator-proof/reserved-acts.js"
import { mintSessionToken, SESSION_TOKEN_HEADER } from "../sessions/credentials.js"

const PATH = "/approvals/rules/request"
const TARGET = "app:crm/merge"
const FIRST = { defaults: { "*": "allow", rules: { [TARGET]: "deny" } } }
const LOOSER = { defaults: { "*": "allow" } }

let home: string
let prev: string | undefined
let configPath: string
let engine: ApprovalsEngine
let server: Server

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "rules-request-"))
  configPath = join(home, "config.json")
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  resetReservedActCounts()
  engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: createSessionEventBus(),
    channels: [WEB_CLICK_CHANNEL],
    rulesChange: {
      apply: (record, payload, proof) => applyRulesChange({ stateDir: home, configPath }, record, payload, proof),
      settle: (record, payload) => settleRulesChange({ stateDir: home, configPath }, record, payload),
    },
  })
  server = createServer(withRequestProof((req, res) => {
    const path = (req.url ?? "").split("?")[0] ?? ""
    void handleApprovals(req, res, path, engine, { webOrigins: [] })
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

interface Over { unsigned?: true; headers?: Record<string, string>; origin?: string; method?: "GET" | "POST"; path?: string }

/** A call as the command makes it: signed over the exact method, address and body. */
async function call(body: unknown, over: Over = {}): Promise<{ status: number; body: any }> {
  const method = over.method ?? "POST"
  const path = over.path ?? PATH
  const text = method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body)
  const signed = over.unsigned ? {} : operatorCredentialHeaders({ url: `http://127.0.0.1:${port()}${path}`, method, body: text, env: {}, ...(over.origin ? { origin: over.origin } : {}) })
  // `node:http`, so that every header (Origin, Host) is sent as given.
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: port(), method, path, headers: { ...signed, "content-type": "application/json", ...over.headers } }, res => {
      let raw = ""
      res.on("data", c => (raw += String(c)))
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : undefined }))
    })
    req.on("error", reject)
    req.end(text)
  })
}

const human = () => createHumanProof({ channel: WEB_CLICK_CHANNEL, actor: "owner", decidedAt: new Date().toISOString() })
const nothingOpened = (): void => {
  expect(engine.list()).toEqual([])
  expect(readRulesSeal(home).kind).toBe("absent")
  expect(existsSync(configPath)).toBe(false)
}

describe("opening writes nothing", () => {
  it("opens one pending request, and neither seals nor touches the configuration", async () => {
    writeFileSync(configPath, '{"approvals":{}}')
    const r = await call({ rules: FIRST })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ ok: true, id: expect.any(String), payloadHash: engine.get(r.body.id)!.payloadHash })
    expect(engine.get(r.body.id)).toMatchObject({ kind: "rules_change", status: "pending", personal: true })
    expect(readRulesSeal(home).kind).toBe("absent")
    expect(readFileSync(configPath, "utf8")).toBe('{"approvals":{}}')
  })
  it("seals the first rules only at the confirmation, end to end", async () => {
    const opened = await call({ rules: FIRST, reason: "first set" })
    const path = `${PATH}/${opened.body.id}`
    const shown = await call(undefined, { method: "GET", path })
    expect(shown.body.payloadHash).toBe(opened.body.payloadHash)
    expect(readRulesSeal(home).kind).toBe("absent")
    const done = await call({ decision: "approve", hash: shown.body.payloadHash }, { path: `${path}/decision` })
    expect(done.body).toMatchObject({ status: "approved", outcome: { applied: true } })
    const seal = readRulesSeal(home)
    expect(seal.kind === "ok" && seal.seal.block).toEqual(FIRST)
    expect(JSON.parse(readFileSync(configPath, "utf8")).approvals.rules).toEqual(FIRST)
  })
  it("keeps one proposal open at a time", async () => {
    const first = await call({ rules: FIRST })
    const second = await call({ rules: LOOSER })
    expect(second.status).toBe(409)
    expect(second.body).toMatchObject({ error: "proposal_open", approvalId: first.body.id })
    expect(engine.list()).toHaveLength(1)
  })
})

describe("who may not open", () => {
  const refused = async (over: Over): Promise<void> => {
    const r = await call({ rules: FIRST }, over)
    expect(r.status).toBe(403)
    nothingOpened()
  }
  it("a caller with no proof, and one with only a bearer", async () => {
    await refused({ unsigned: true })
    await refused({ unsigned: true, headers: { authorization: "Bearer daemon-token" } })
  })
  it("an agent session, even when it also signs as the operator", async () => {
    const token = mintSessionToken("sess_agent")
    await refused({ unsigned: true, headers: { [SESSION_TOKEN_HEADER]: token } })
    await refused({ headers: { [SESSION_TOKEN_HEADER]: token } })
    await refused({ headers: { [SESSION_TOKEN_HEADER]: "not-a-token" } })
  })
  it("any request with an Origin", async () => {
    await refused({ headers: { origin: `http://127.0.0.1:${port()}` } })
    await refused({ headers: { origin: "null" } })
  })
  it("an app call token, an app device token and a link token", async () => {
    await refused({ headers: { [APP_CALL_TOKEN_HEADER]: "tok" } })
    await refused({ headers: { [APP_DEVICE_HEADER]: "tok" } })
    await refused({ unsigned: true, headers: { authorization: "Bearer link-session-token" } })
    await refused({ unsigned: true, path: `${PATH}?lt=link-session-token` })
  })
  it("another host: a forwarded request, another Host header, a paired device", async () => {
    await refused({ headers: { "x-forwarded-for": "203.0.113.7" } })
    await refused({ headers: { host: `daemon.example:${port()}` } })
    await refused({ origin: "paired:abcd1234" })
  })
})

describe("what may not be opened", () => {
  it.each([
    ["no block", {}],
    ["an unreadable block", { rules: { nope: 1 } }],
    ["an unknown verdict", { rules: { defaults: { rules: { [TARGET]: "maybe" } } } }],
    ["another field", { rules: FIRST, approve: true }],
    ["a body that is not JSON", "{"],
  ])("refuses %s", async (_name, body) => {
    expect((await call(body)).status).toBe(400)
    nothingOpened()
  })
  it.each([0x202e, 0x200b, 0x00a0, 0x0009, 0x000a, 0x3164, 0xe0041, 0xe0100, 0x1d173])("refuses the hidden character %i in a name or the reason", async code => {
    const c = String.fromCodePoint(code)
    const named = await call({ rules: { defaults: { rules: { [`app:crm/mer${c}ge`]: "deny" } } } })
    expect(named.status).toBe(400)
    if (code !== 0x000a) expect((await call({ rules: FIRST, reason: `a${c}b` })).status).toBe(400)
    nothingOpened()
  })
})

describe("what the confirmation shows", () => {
  it("holds the exact block and the difference with the sealed rules", async () => {
    await sealRules(home, FIRST, human())
    const opened = await call({ rules: LOOSER })
    const record = engine.get(opened.body.id)!
    const preview = record.preview as { block: unknown; text: string; replaces: string; changes: { loosens: string[] } }
    expect(preview.block).toEqual(LOOSER)
    expect(preview.changes.loosens.join("\n")).toContain(TARGET)
    expect(preview.text).toContain("deny -> no rule")
    expect(preview.replaces).toMatch(/^sealed rules /)
    const seal = readRulesSeal(home)
    expect(seal.kind === "ok" && seal.seal.block).toEqual(FIRST)
  })
})

it("is tabled with the other rules change routes", () => {
  expect(httpReservedActOf("POST", PATH)).toMatchObject({ label: "POST /approvals/rules/request", act: "approval_card_decision" })
})
