/**
 * A request to change the rules answered at the terminal. Real engine, real seal, real configuration file; the confirmation route is called as the daemon calls it.
 * Every operator, target and value is invented.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import type { IncomingMessage, ServerResponse } from "node:http"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { createSessionEventBus } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { applyRulesChange, settleRulesChange, registerRulesProposeTool } from "../approvals/rules-change/index.js"
import { OPERATOR_TERMINAL_ACTOR, OPERATOR_TERMINAL_CHANNEL } from "../approvals/rules-change/engine-glue.js"
import { handleRulesRequest } from "../approvals/rules-change/confirm-route.js"
import { mintTerminalMark } from "../approvals/rules-change/terminal-mark.js"
import { createHumanProof } from "../approvals/rules/human-proof.js"
import { RULES_HISTORY_DIR, hashRulesBlock, readRulesSeal, sealRules } from "../approvals/rules/seal.js"
import { ApprovalNotPendingError } from "../approvals/types.js"
import { APP_CALL_TOKEN_HEADER } from "../approvals/app-calls/tokens.js"
import { handleApprovals } from "../approvals/http.js"
import { createDaemonCallGate } from "../approvals/call-gate/daemon.js"
import { createPanelService } from "../approvals/rules-draft/panel.js"
import { createDraftStore } from "../approvals/rules-draft/store.js"
import { runWithProof } from "../operator-proof/context.js"
import type { CallerProof } from "../operator-proof/caller.js"

const EVIDENCE = { ipAddress: "127.0.0.1", userAgent: "test" }
const SESSIONS: Record<string, { operator?: string }> = { sess_w: { operator: "operator:writer" } }
const TARGET = "app:crm/merge"
const FIRST = { defaults: { rules: { [TARGET]: "ask" } } }
const DENY = { defaults: { rules: { [TARGET]: "deny" } } }

let home: string
let configPath: string
const engines: ApprovalsEngine[] = []

/** No owner is declared on any channel: only the terminal can answer. */
function boot(over: { owner?: boolean } = {}): ApprovalsEngine {
  const engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: createSessionEventBus(),
    channels: [WEB_CLICK_CHANNEL],
    ...(over.owner ? { owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c: string, actor: string | undefined) => actor === "owner" } } : {}),
    operatorOfSession: id => SESSIONS[id]?.operator,
    rulesChange: {
      apply: (record, payload, proof) => applyRulesChange({ stateDir: home, configPath }, record, payload, proof),
      settle: (record, payload) => settleRulesChange({ stateDir: home, configPath }, record, payload),
    },
  })
  engines.push(engine)
  return engine
}

async function propose(engine: ApprovalsEngine, rules: unknown): Promise<Record<string, any>> {
  const server = new McpServer({ name: "t", version: "1" })
  registerRulesProposeTool(server, { engine, callerSessionId: "sess_w", operatorOf: id => SESSIONS[id]?.operator, stateDir: () => home, configPath })
  const client = new Client({ name: "c", version: "1" })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  const out = await client.callTool({ name: "approval_rules_propose", arguments: { rules } })
  return JSON.parse((out.content as Array<{ text: string }>)[0]!.text) as Record<string, any>
}

const human = () => createHumanProof({ channel: WEB_CLICK_CHANNEL, actor: "owner", decidedAt: new Date().toISOString() })
const terminal = (over: Record<string, unknown> = {}) => ({ ...EVIDENCE, terminal: mintTerminalMark(), ...over })

interface Sent { status: number; body: any }
/**
 * The route is called here with a proof GIVEN to it (`runWithProof`), to test what it decides. That does not show the route works with a real credential: the
 * daemon judges the operator's proof only after the body was read, and that is in `approvals-rules-terminal-proof.test.ts`, through a real HTTP server.
 */
async function route(method: string, path: string, proof: CallerProof | undefined, over: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Sent> {
  const raw = over.body === undefined ? [] : [Buffer.from(JSON.stringify(over.body))]
  const req = Object.assign(Readable.from(raw), { method, url: path, headers: { ...(over.headers ?? {}) }, socket: { remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage
  const sent: Sent = { status: 0, body: undefined }
  const res = {
    setHeader() {},
    writeHead(s: number) { sent.status = s; return res },
    end(b?: string) { sent.body = b ? JSON.parse(b) : undefined },
  } as unknown as ServerResponse
  const run = () => handleRulesRequest(req, res, path, engines[0]!)
  await (proof === undefined ? run() : Promise.resolve(runWithProof({ current: () => proof }, run)))
  return sent
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "rules-terminal-"))
  configPath = join(home, "config.json")
})
afterEach(() => {
  for (const e of engines.splice(0)) e.dispose()
  rmSync(home, { recursive: true, force: true })
})

describe("a proposal with no owner on any phone channel", () => {
  it("opens, on the terminal alone (it used to be refused as owner_unknown)", async () => {
    const e = boot()
    const out = await propose(e, DENY)
    expect(out.error).toBeUndefined()
    expect(e.get(out.id)).toMatchObject({ kind: "rules_change", personal: true, status: "pending", channels: [OPERATOR_TERMINAL_CHANNEL] })
  })

  it("is not answered by the terminal channel without the mark, whatever actor it names, and not by a phone-side actor either", async () => {
    const e = boot()
    const { id } = await propose(e, DENY)
    for (const evidence of [{ ...EVIDENCE, fullView: true as const }, { ...EVIDENCE, fullView: true as const, actorId: OPERATOR_TERMINAL_ACTOR }, { ...EVIDENCE, fullView: true as const, terminal: {} }, { ...EVIDENCE, fullView: true as const, terminal: "yes" }]) {
      await expect(e.decideByChannel(id, "approve", OPERATOR_TERMINAL_CHANNEL, evidence)).rejects.toMatchObject({ code: "personal_only" })
    }
    await expect(e.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, { ...EVIDENCE, fullView: true, actorId: OPERATOR_TERMINAL_ACTOR })).rejects.toBeDefined()
    expect(e.get(id)?.status).toBe("pending")
    expect(readRulesSeal(home).kind).toBe("absent")
  })

  it("a mark alone is not a yes: the whole request must have been shown", async () => {
    const e = boot()
    const { id } = await propose(e, DENY)
    await expect(e.decideByChannel(id, "approve", OPERATOR_TERMINAL_CHANNEL, terminal())).rejects.toMatchObject({ code: "full_view_required" })
    expect(e.get(id)?.status).toBe("pending")
  })

  it("a marked decision with the full view seals the block, under the terminal channel and actor", async () => {
    const e = boot()
    await sealRules(home, FIRST, human())
    const { id } = await propose(e, DENY)
    const done = await e.decideByChannel(id, "approve", OPERATOR_TERMINAL_CHANNEL, terminal({ fullView: true }))
    expect(done.rulesOutcome).toEqual({ applied: true })
    expect(done.decision).toMatchObject({ channel: OPERATOR_TERMINAL_CHANNEL, actorId: OPERATOR_TERMINAL_ACTOR })
    const seal = readRulesSeal(home)
    expect(seal.kind === "ok" && seal.seal).toMatchObject({ block: DENY, author: OPERATOR_TERMINAL_ACTOR, channel: OPERATOR_TERMINAL_CHANNEL })
  })

  it("a refusal at the terminal needs the mark too, and writes nothing", async () => {
    const e = boot()
    const { id } = await propose(e, DENY)
    await expect(e.decideByChannel(id, "deny", OPERATOR_TERMINAL_CHANNEL, EVIDENCE)).rejects.toMatchObject({ code: "personal_only" })
    expect((await e.decideByChannel(id, "deny", OPERATOR_TERMINAL_CHANNEL, terminal())).status).toBe("denied")
    expect(readRulesSeal(home).kind).toBe("absent")
  })

  it("the first answer wins: the terminal after the owner's yes is refused as not pending", async () => {
    const e = boot({ owner: true })
    const { id } = await propose(e, DENY)
    expect(e.get(id)?.channels).toEqual([WEB_CLICK_CHANNEL, OPERATOR_TERMINAL_CHANNEL])
    await e.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, { ...EVIDENCE, actorId: "owner", fullView: true })
    await expect(e.decideByChannel(id, "approve", OPERATOR_TERMINAL_CHANNEL, terminal({ fullView: true }))).rejects.toBeInstanceOf(ApprovalNotPendingError)
  })
})

describe("no other request carries the terminal", () => {
  it("an ordinary request that names it in its channels never gets it, and a decision by it is refused, marked or not", async () => {
    const e = boot({ owner: true })
    const a = e.openRequest({ kind: "plain", title: "t", preview: {}, payload: { a: 1 }, channels: [OPERATOR_TERMINAL_CHANNEL] }, { operator: true }).record
    expect(a.channels).not.toContain(OPERATOR_TERMINAL_CHANNEL)
    await expect(e.decideByChannel(a.id, "approve", OPERATOR_TERMINAL_CHANNEL, terminal())).rejects.toThrow(/not allowed/)
    expect(e.get(a.id)?.status).toBe("pending")
  })

  it("is not an owner on any other channel, and is no channel a list can enable", () => {
    const listed = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL, OPERATOR_TERMINAL_CHANNEL] })
    engines.push(listed)
    expect(listed.enabledChannels).toEqual([WEB_CLICK_CHANNEL])
    expect(listed.isOwnerDecision(WEB_CLICK_CHANNEL, OPERATOR_TERMINAL_ACTOR)).toBe(false)
    expect(listed.isOwnerDecision(OPERATOR_TERMINAL_CHANNEL, undefined)).toBe(false)
  })
})

describe("the confirmation route", () => {
  const operator: CallerProof = { kind: "operator" }
  const refused: Array<[string, CallerProof | undefined]> = [
    ["a session, even a proved one", { kind: "session", sessionId: "sess_w" }],
    ["a scope", { kind: "scope" }],
    ["a paired device", { kind: "paired", origin: "paired:x" }],
    ["a claim", { kind: "claim", claimedSessionId: "sess_w" }],
    ["an anonymous call", { kind: "anonymous" }],
    ["an invalid operator proof", { kind: "invalid", of: "operator-proof" }],
    ["no proof context", undefined],
  ]

  it("reads a request for the operator's proof only, and shows the hash the answer must carry", async () => {
    const e = boot()
    const { id } = await propose(e, DENY)
    const ok = await route("GET", `/approvals/rules/request/${id}`, operator)
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ id, status: "pending", payloadHash: e.get(id)!.payloadHash, preview: { full: true, block: DENY } })
    for (const [name, proof] of refused) {
      const r = await route("GET", `/approvals/rules/request/${id}`, proof)
      expect(r.status, name).toBe(403)
      expect(JSON.stringify(r.body), name).not.toContain("payloadHash")
    }
  })

  it("refuses any Origin and any app call token, and any other kind of request", async () => {
    const e = boot()
    const { id } = await propose(e, DENY)
    const cases: Array<Record<string, string>> = [{ origin: "http://127.0.0.1:1" }, { origin: "null" }, { origin: "" }, { [APP_CALL_TOKEN_HEADER]: "x" }]
    for (const headers of cases) {
      expect((await route("GET", `/approvals/rules/request/${id}`, operator, { headers })).status, JSON.stringify(headers)).toBe(403)
    }
    const plain = e.openRequest({ kind: "plain", title: "t", preview: {}, payload: { a: 1 } }, { operator: true }).record
    expect((await route("GET", `/approvals/rules/request/${plain.id}`, operator)).status).toBe(404)
    expect((await route("GET", "/approvals/rules/request/apr_nope", operator)).status).toBe(404)
    expect((await route("PUT", `/approvals/rules/request/${id}`, operator)).status).toBe(405)
  })

  it("judges the proof before it reads the id: a malformed id is 403 for a stranger and 404 for the operator, and never an error", async () => {
    const e = boot()
    expect(e.enabledChannels).toBeDefined()
    for (const path of ["/approvals/rules/request/%", "/approvals/rules/request/%E0%A4%A", "/approvals/rules/request/%zz/decision"]) {
      const method = path.endsWith("/decision") ? "POST" : "GET"
      for (const [name, proof] of refused) expect((await route(method, path, proof, { body: { decision: "deny" } })).status, `${name} ${path}`).toBe(403)
      expect((await route(method, path, operator, { body: { decision: "deny" } })).status, path).toBe(404)
    }
  })

  it("the ids the daemon gives are the ones the command accepts", async () => {
    const e = boot()
    const { id } = await propose(e, DENY)
    expect(id).toMatch(/^apr_[A-Za-z0-9]{1,64}$/)
    expect(e.openRequest({ kind: "plain", title: "t", preview: {}, payload: { n: 1 } }, { operator: true }).record.id).toMatch(/^apr_[A-Za-z0-9]{1,64}$/)
  })

  it("an answer from anyone but the operator writes nothing", async () => {
    const e = boot()
    const { id } = await propose(e, DENY)
    const hash = e.get(id)!.payloadHash
    for (const [name, proof] of refused) {
      expect((await route("POST", `/approvals/rules/request/${id}/decision`, proof, { body: { decision: "approve", hash } })).status, name).toBe(403)
    }
    expect((await route("POST", `/approvals/rules/request/${id}/decision`, operator, { headers: { origin: "http://x" }, body: { decision: "approve", hash } })).status).toBe(403)
    expect(e.get(id)?.status).toBe("pending")
    expect(readRulesSeal(home).kind).toBe("absent")
  })

  it("an approval needs the hash that was displayed; a refusal does not", async () => {
    const e = boot()
    await sealRules(home, FIRST, human())
    const { id } = await propose(e, DENY)
    for (const hash of [undefined, "", "0".repeat(64), e.get(id)!.payloadHash.toUpperCase()]) {
      const r = await route("POST", `/approvals/rules/request/${id}/decision`, operator, { body: { decision: "approve", ...(hash !== undefined ? { hash } : {}) } })
      expect(r.status, String(hash)).toBe(409)
      expect(r.body.error).toBe("hash_mismatch")
    }
    expect((await route("POST", `/approvals/rules/request/${id}/decision`, operator, { body: { decision: "maybe" } })).status).toBe(400)
    expect(e.get(id)?.status).toBe("pending")
    const done = await route("POST", `/approvals/rules/request/${id}/decision`, operator, { body: { decision: "approve", hash: e.get(id)!.payloadHash } })
    expect(done.status).toBe(200)
    expect(done.body).toMatchObject({ status: "approved", outcome: { applied: true } })
    expect((readRulesSeal(home) as { seal?: { block: unknown } }).seal?.block).toEqual(DENY)
  })

  it("a second answer is refused as not pending, and a refusal from the terminal writes nothing", async () => {
    const e = boot()
    const a = await propose(e, DENY)
    const first = await route("POST", `/approvals/rules/request/${a.id}/decision`, operator, { body: { decision: "deny" } })
    expect(first.body).toMatchObject({ ok: true, status: "denied" })
    const again = await route("POST", `/approvals/rules/request/${a.id}/decision`, operator, { body: { decision: "deny" } })
    expect(again.status).toBe(409)
    expect(again.body.error).toBe("not_pending")
    expect(readRulesSeal(home).kind).toBe("absent")
  })

  it("the rules moved since the request: the yes writes nothing and says so (seal AND copy are checked when writing)", async () => {
    const e = boot()
    await sealRules(home, FIRST, human())
    const { id } = await propose(e, DENY)
    writeFileSync(configPath, JSON.stringify({ approvals: { rules: { defaults: { rules: { "app:other/x": "deny" } } } } }))
    const done = await route("POST", `/approvals/rules/request/${id}/decision`, operator, { body: { decision: "approve", hash: e.get(id)!.payloadHash } })
    expect(done.body.outcome).toMatchObject({ applied: false, reason: "copy_changed" })
    expect((readRulesSeal(home) as { seal?: { block: unknown } }).seal?.block).toEqual(FIRST)
  })
})

describe("the door by which adapters decide", () => {
  it("POST /approvals/:id/decision/operator_terminal is refused, with the shared secret an adapter would hold, and nothing is decided", async () => {
    const e = boot()
    const { id } = await propose(e, DENY)
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ decision: "approve" }))]), {
      method: "POST", url: `/approvals/${id}/decision/${OPERATOR_TERMINAL_CHANNEL}`, headers: { authorization: "Bearer s3cret" }, socket: { remoteAddress: "127.0.0.1" },
    }) as unknown as IncomingMessage
    const sent: Sent = { status: 0, body: undefined }
    const res = { setHeader() {}, writeHead(s: number) { sent.status = s; return res }, end(b?: string) { sent.body = b ? JSON.parse(b) : undefined } } as unknown as ServerResponse
    await handleApprovals(req, res, `/approvals/${id}/decision/${OPERATOR_TERMINAL_CHANNEL}`, e, {
      token: "t", webOrigins: [], adapterSurfaces: [{ channel: OPERATOR_TERMINAL_CHANNEL, secret: "s3cret" } as never],
    })
    expect(sent.status).toBe(403)
    expect(e.get(id)?.status).toBe("pending")
  })
})

describe("what is kept of a change", () => {
  it("the block a seal replaces is kept whole, 0600, under its date and hash; a block sealed again leaves each of its lives", async () => {
    await sealRules(home, FIRST, human(), () => new Date("2026-12-24T10:00:00.000Z"))
    await sealRules(home, DENY, human(), () => new Date("2026-12-24T11:00:00.000Z"))
    await sealRules(home, FIRST, human(), () => new Date("2026-12-24T12:00:00.000Z"))
    await sealRules(home, DENY, human(), () => new Date("2026-12-24T13:00:00.000Z"))
    const files = readdirSync(join(home, RULES_HISTORY_DIR)).sort()
    expect(files).toHaveLength(3)
    const kept = files.map(f => JSON.parse(readFileSync(join(home, RULES_HISTORY_DIR, f), "utf8")) as { hash: string; sealedAt: string; block: unknown })
    expect(kept.map(k => k.hash)).toEqual([hashRulesBlock(FIRST), hashRulesBlock(DENY), hashRulesBlock(FIRST)])
    expect(kept.map(k => k.sealedAt)).toEqual(["2026-12-24T10:00:00.000Z", "2026-12-24T11:00:00.000Z", "2026-12-24T12:00:00.000Z"])
    for (const f of files) expect(statSync(join(home, RULES_HISTORY_DIR, f)).mode & 0o777).toBe(0o600)
  })

  it("a change whose old block cannot be kept is refused, and the seal stays as it was", async () => {
    await sealRules(home, FIRST, human())
    // A FILE where the folder should be: the copy cannot be made.
    writeFileSync(join(home, RULES_HISTORY_DIR), "in the way")
    await expect(sealRules(home, DENY, human())).rejects.toMatchObject({ code: "history_failed" })
    expect((readRulesSeal(home) as { seal?: { block: unknown } }).seal?.block).toEqual(FIRST)
    const e = boot()
    const { id } = await propose(e, DENY)
    const done = await e.decideByChannel(id, "approve", OPERATOR_TERMINAL_CHANNEL, terminal({ fullView: true }))
    expect(done.rulesOutcome).toMatchObject({ applied: false, reason: "history_failed" })
    expect(existsSync(join(home, "rules-apply.json"))).toBe(false)
  })
})

describe("end to end, through the daemon's own gate", () => {
  const operator: CallerProof = { kind: "operator" }
  const gateOf = () => createDaemonCallGate({ registry: { get: (id: string) => SESSIONS[id] } as never, findApprovalForCall: () => undefined, stateDir: home, configPath, log: () => {} })
  const call = { site: "daemon" as const, target: TARGET, sessionId: "sess_w", payload: {} }
  const BASE = { defaults: { rules: { "app:x/y": "ask" } } }

  /** The panel's whole path: a gesture, a draft, a request sent for confirmation, a yes at the terminal with the hash the command displays. */
  async function throughPanel(e: ApprovalsEngine, gesture: unknown): Promise<unknown> {
    const service = createPanelService({ store: createDraftStore(), stateDir: () => home, configPath })
    const made = await service.create("reader", gesture)
    if (!made.ok) throw new Error(`${made.code}: ${made.message}`)
    const sent = await service.send("reader", e)
    if (!sent.ok) throw new Error(`${sent.code}: ${sent.message}`)
    const shown = await route("GET", `/approvals/rules/request/${sent.request.id}`, operator)
    const answered = await route("POST", `/approvals/rules/request/${sent.request.id}/decision`, operator, { body: { decision: "approve", hash: shown.body.payloadHash } })
    expect(answered.status).toBe(200)
    return answered.body
  }

  it("a rule added from the panel judges the next call; the call before it was not refused", async () => {
    const e = boot()
    await sealRules(home, BASE, human())
    const gate = gateOf()
    expect((await gate.check(call)).kind).not.toBe("refuse")
    const answer = await throughPanel(e, { kind: "set", layer: { kind: "defaults" }, target: TARGET, verdict: "deny", preview: { agent: "writer", target: TARGET } })
    expect(answer).toMatchObject({ status: "approved", outcome: { applied: true } })
    expect((await gate.check(call)).kind).toBe("refuse")
    const seal = readRulesSeal(home)
    expect(seal.kind === "ok" && seal.seal.block).toEqual({ defaults: { rules: { "app:x/y": "ask", [TARGET]: "deny" } } })
    expect(JSON.parse(readFileSync(configPath, "utf8")).approvals.rules).toEqual({ defaults: { rules: { "app:x/y": "ask", [TARGET]: "deny" } } })
  })

  it("a rule removed from the panel stops applying at the next call, which the rest of the rules judge", async () => {
    const e = boot()
    await sealRules(home, { defaults: { rules: { "app:x/y": "ask", [TARGET]: "deny" } } }, human())
    writeFileSync(configPath, JSON.stringify({ version: 1, approvals: { rules: { defaults: { rules: { "app:x/y": "ask", [TARGET]: "deny" } } } } }))
    const gate = gateOf()
    expect((await gate.check(call)).kind).toBe("refuse")
    const answer = await throughPanel(e, { kind: "remove", layer: { kind: "defaults" }, target: TARGET, preview: { agent: "writer", target: TARGET } })
    expect(answer).toMatchObject({ status: "approved", outcome: { applied: true } })
    expect((await gate.check(call)).kind).not.toBe("refuse")
    // The block that was replaced is kept whole.
    const kept = readdirSync(join(home, RULES_HISTORY_DIR))
    expect(kept).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(home, RULES_HISTORY_DIR, kept[0]!), "utf8")).block).toEqual({ defaults: { rules: { "app:x/y": "ask", [TARGET]: "deny" } } })
  })

  it("the same change refused at the terminal changes nothing for the next call", async () => {
    const e = boot()
    await sealRules(home, BASE, human())
    const service = createPanelService({ store: createDraftStore(), stateDir: () => home, configPath })
    await service.create("reader", { kind: "set", layer: { kind: "defaults" }, target: TARGET, verdict: "deny" })
    const sent = await service.send("reader", e)
    if (!sent.ok) throw new Error(sent.message)
    expect((await route("POST", `/approvals/rules/request/${sent.request.id}/decision`, operator, { body: { decision: "deny" } })).body).toMatchObject({ status: "denied" })
    expect((await gateOf().check(call)).kind).not.toBe("refuse")
    expect(service.state("reader", e).request).toMatchObject({ status: "denied" })
  })
})
