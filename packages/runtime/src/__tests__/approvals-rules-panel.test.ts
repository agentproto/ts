/**
 * What the approvals panel does with a draft: prepare it, send it as ONE request for confirmation, cancel it, say where it stands.
 * Real engine, real seal, real configuration file; the routes are called through the real edge. Every operator, target and value is invented.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import type { IncomingMessage, ServerResponse } from "node:http"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { isolationInputOf, serveEdge } from "../http/edge.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { applyRulesChange, settleRulesChange, NO_SEAL } from "../approvals/rules-change/index.js"
import { FIRST_SEAL_NOTE, rulesChangeRequest } from "../approvals/rules-change/request.js"
import { OPERATOR_TERMINAL_CHANNEL } from "../approvals/rules-change/engine-glue.js"
import { mintTerminalMark } from "../approvals/rules-change/terminal-mark.js"
import { createHumanProof } from "../approvals/rules/human-proof.js"
import { sealRules } from "../approvals/rules/seal.js"
import { createPanelService, PANEL_PROPOSER, type PanelService } from "../approvals/rules-draft/panel.js"
import { handleRulesDraft } from "../approvals/rules-draft/route.js"
import { createDraftStore } from "../approvals/rules-draft/store.js"
import { createRulesGrants } from "../approvals/rules-read/grants.js"
import { RULES_GRANT_CODE_HEADER, RULES_GRANT_HEADER } from "../approvals/rules-read/route.js"
import { APP_CALL_TOKEN_HEADER } from "../approvals/app-calls/tokens.js"
import { labelOfApp } from "../apps/isolated/settings.js"

const SEND = "app:crm/send_mail"
const BASE = { agents: { other: { rules: { "app:x/y": "ask" } } } }
const deny = { kind: "set", layer: { kind: "agent", name: "drafter" }, target: SEND, verdict: "deny" }
const ALLOWED_KEYS = ["agentText", "block", "changes", "full", "notes", "replaces", "summary", "text"]

let home: string
let configPath: string
let engine: ApprovalsEngine
let service: PanelService
const human = () => createHumanProof({ channel: WEB_CLICK_CHANNEL, actor: "owner", decidedAt: new Date().toISOString() })

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "rules-panel-"))
  configPath = join(home, "config.json")
  engine = createApprovalsEngine({
    homeDir: home, sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL],
    rulesChange: {
      apply: (record, payload, proof) => applyRulesChange({ stateDir: home, configPath }, record, payload, proof),
      settle: (record, payload) => settleRulesChange({ stateDir: home, configPath }, record, payload),
    },
  })
  service = createPanelService({ store: createDraftStore(), stateDir: () => home, configPath })
  await sealRules(home, BASE, human())
})
afterEach(() => {
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
})

describe("sending a draft", () => {
  it("opens one request of the kind a proposal opens, whose preview has the keys the approval page reads and the notes first", async () => {
    expect((await service.create("a", deny)).ok).toBe(true)
    const sent = await service.send("a", engine)
    if (!sent.ok) throw new Error(sent.message)
    const record = engine.get(sent.request.id)!
    expect(record).toMatchObject({ kind: "rules_change", personal: true, status: "pending", channels: [OPERATOR_TERMINAL_CHANNEL] })
    expect(sent.request).toMatchObject({ status: "pending", phone: false })
    const preview = record.preview as Record<string, unknown>
    expect(Object.keys(preview).every(k => ALLOWED_KEYS.includes(k)), Object.keys(preview).join()).toBe(true)
    expect(preview).toMatchObject({ full: true })
    const notes = preview.notes as string[]
    expect(notes).toHaveLength(2)
    expect(notes[0]).toMatch(/before and after/)
    expect(notes[0]).toContain(SEND)
    expect(notes[1]).toMatch(/not judged/)
    expect(preview.agentText).toBeUndefined()
    expect(engine.getPayload(record.id)).toMatchObject({ proposedBy: PANEL_PROPOSER })
  })

  it("says a draft with no agent and tool was not tried on the gate, in the notes", async () => {
    await service.create("a", { kind: "set", layer: { kind: "defaults" }, target: "app:crm/*", verdict: "ask" })
    const sent = await service.send("a", engine)
    if (!sent.ok) throw new Error(sent.message)
    expect(((engine.get(sent.request.id)!.preview as { notes: string[] }).notes)[0]).toMatch(/not tried on the gate/)
  })

  it("sends nothing without a draft, and a draft once only while its request waits", async () => {
    expect(await service.send("a", engine)).toMatchObject({ ok: false, code: "no_draft" })
    await service.create("a", deny)
    expect((await service.send("a", engine)).ok).toBe(true)
    expect(await service.send("a", engine)).toMatchObject({ ok: false, code: "request_open" })
  })

  it("lets one request of the panel wait at a time, whoever sends: another reader is told to cancel first, without being told whose", async () => {
    await service.create("a", deny)
    await service.send("a", engine)
    await service.create("b", { ...deny, verdict: "ask" })
    const refused = await service.send("b", engine)
    expect(refused).toMatchObject({ ok: false, code: "panel_request_open" })
    expect(JSON.stringify(refused)).not.toMatch(/apr_/)
    expect(engine.list({ status: "pending" })).toHaveLength(1)
  })

  it("checks the seal and the copy again when it sends: a rule that moved since the draft is never sent", async () => {
    await service.create("a", deny)
    await sealRules(home, { agents: { other: { rules: { "app:x/y": "deny" } } } }, human())
    expect(await service.send("a", engine)).toMatchObject({ ok: false, code: "rules_moved" })
    await service.create("a", deny)
    writeFileSync(configPath, JSON.stringify({ approvals: { rules: { defaults: { rules: { "app:z/z": "deny" } } } } }))
    expect(await service.send("a", engine)).toMatchObject({ ok: false, code: "rules_moved" })
    expect(engine.list({ status: "pending" })).toHaveLength(0)
  })

  it("does not offer again, as it is, a content the owner refused", async () => {
    await service.create("a", deny)
    const first = await service.send("a", engine)
    if (!first.ok) throw new Error(first.message)
    await engine.decideByChannel(first.request.id, "deny", OPERATOR_TERMINAL_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "t", terminal: mintTerminalMark() })
    await service.create("a", deny)
    expect(await service.send("a", engine)).toMatchObject({ ok: false, code: "refused_content" })
  })
})

describe("one reader, one draft, one request", () => {
  it("another reader's state is empty, and cancelling what is not yours is unknown", async () => {
    await service.create("a", deny)
    await service.send("a", engine)
    expect(service.state("a", engine).request).toBeDefined()
    expect(service.state("b", engine)).toEqual({})
    expect(await service.cancel("b", engine)).toMatchObject({ ok: false, code: "unknown" })
    expect(engine.list({ status: "pending" })).toHaveLength(1)
  })

  it("cancels its own request, which then says so, and a new one can be sent", async () => {
    await service.create("a", deny)
    const sent = await service.send("a", engine)
    if (!sent.ok) throw new Error(sent.message)
    const done = await service.cancel("a", engine)
    expect(done).toMatchObject({ ok: true, request: { id: sent.request.id, status: "cancelled" } })
    expect(await service.cancel("a", engine)).toMatchObject({ ok: false, code: "not_open" })
    await service.create("a", { ...deny, verdict: "ask" })
    expect((await service.send("a", engine)).ok).toBe(true)
  })

  it("reports where the request stands after the answer, with whether anything was written", async () => {
    await service.create("a", deny)
    const sent = await service.send("a", engine)
    if (!sent.ok) throw new Error(sent.message)
    await engine.decideByChannel(sent.request.id, "approve", OPERATOR_TERMINAL_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "t", terminal: mintTerminalMark(), fullView: true })
    expect(service.state("a", engine).request).toMatchObject({ status: "approved", outcome: { applied: true }, decided: { decision: "approved", channel: OPERATOR_TERMINAL_CHANNEL } })
  })

  it("a request outlives the reader's grant: it stays open and can be cancelled by the operator's own route, while the reader that sent it is gone", async () => {
    await service.create("a", deny)
    const sent = await service.send("a", engine)
    if (!sent.ok) throw new Error(sent.message)
    expect(service.state("a-later-grant", engine)).toEqual({})
    expect(engine.get(sent.request.id)?.status).toBe("pending")
    expect((await engine.cancel(sent.request.id, { operator: true }, { reason: "operator" })).status).toBe("cancelled")
  })
})

describe("the preview an agent's proposal opens", () => {
  const source = { block: { agents: { x: { rules: { a: "deny" } } } }, copy: { state: "none" as const }, copyHash: "none", proposedBy: "operator:writer" }
  it("says the effect of a first seal in its notes, and only there", () => {
    const first = rulesChangeRequest({ ...source, sealedBlock: undefined, baseHash: NO_SEAL })
    expect(first.preview.notes).toEqual([FIRST_SEAL_NOTE])
    expect(Object.keys(first.preview).every(k => ALLOWED_KEYS.includes(k))).toBe(true)
    expect(JSON.stringify({ ...first.preview, notes: undefined })).not.toContain("Nothing is sealed yet")
  })
  it("has no notes key when something is sealed and nothing is to say", () => {
    const later = rulesChangeRequest({ ...source, sealedBlock: BASE, baseHash: "a".repeat(64) })
    expect("notes" in later.preview).toBe(false)
  })
})

describe("the panel's calls through the edge", () => {
  const ID = "@agentproto/approvals"
  const PORT = 4711
  const host = `${labelOfApp(ID)}.localhost:${PORT}`
  const mine = `http://${host}`
  const registry = { getApp: (id: string) => (id === ID ? {} : undefined) }
  const sandbox = { classifyHost: () => undefined, isSandboxRequest: () => false, handle() {} } as never
  const grants = createRulesGrants()
  const tokenOf = (): string => { const r = grants.exchange(grants.mintCode()!.code); if (!r.ok) throw new Error("no token"); return r.token }

  interface Sent { status: number; body: any }
  async function call(method: string, path: string, over: { host?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Sent> {
    const headers = { host: over.host ?? host, ...(method === "POST" ? { origin: mine } : { "sec-fetch-site": "same-origin" }), ...(over.headers ?? {}) }
    const req = Object.assign(Readable.from(over.body === undefined ? [] : [Buffer.from(JSON.stringify(over.body))]), { method, url: path, headers, socket: { localPort: PORT, remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage
    const sent: Sent = { status: 0, body: undefined }
    const res = { setHeader() {}, writeHead(s: number) { sent.status = s; return res }, end(b?: string) { sent.body = b ? JSON.parse(b) : undefined } } as unknown as ServerResponse
    if (serveEdge(req, res, sandbox, isolationInputOf(registry, { setting: { state: "ok", ids: [] } }))) return sent
    await handleRulesDraft(req, res, path, engine, { grants, service })
    return sent
  }

  it("prepares, reads, sends and cancels with the read grant, and returns what the page shows", async () => {
    const t = { [RULES_GRANT_HEADER]: tokenOf() }
    const made = await call("POST", "/approvals/rules/draft", { headers: t, body: deny })
    expect(made.status).toBe(200)
    expect(made.body.draft).toMatchObject({ gesture: { kind: "set" }, preview: { agent: "operator:drafter", target: SEND } })
    expect((await call("GET", "/approvals/rules/draft", { headers: t })).body.draft.id).toBe(made.body.draft.id)
    const sent = await call("POST", "/approvals/rules/draft/send", { headers: t })
    expect(sent.status).toBe(200)
    expect(sent.body.request).toMatchObject({ status: "pending", phone: false })
    expect((await call("POST", "/approvals/rules/draft/send", { headers: t })).body.error).toBe("request_open")
    expect((await call("POST", "/approvals/rules/draft/cancel", { headers: t })).body.request.status).toBe("cancelled")
  })

  it("answers a reader with another grant 'nothing of yours' and shows it nothing", async () => {
    const a = { [RULES_GRANT_HEADER]: tokenOf() }
    const b = { [RULES_GRANT_HEADER]: tokenOf() }
    await call("POST", "/approvals/rules/draft", { headers: a, body: deny })
    await call("POST", "/approvals/rules/draft/send", { headers: a })
    expect((await call("GET", "/approvals/rules/draft", { headers: b })).body).toEqual({ ok: true })
    expect((await call("POST", "/approvals/rules/draft/cancel", { headers: b })).status).toBe(404)
  })

  it("is refused with no grant, a code, a token that is not one, an app call token, the usual host, or a gesture too large", async () => {
    expect((await call("POST", "/approvals/rules/draft", { body: deny })).body.error).toBe("grant_required")
    const t = tokenOf()
    expect((await call("POST", "/approvals/rules/draft", { headers: { [RULES_GRANT_HEADER]: t, [RULES_GRANT_CODE_HEADER]: "arc_x" }, body: deny })).status).toBe(400)
    expect((await call("POST", "/approvals/rules/draft", { headers: { [RULES_GRANT_HEADER]: "art_nope" }, body: deny })).status).toBe(403)
    expect((await call("POST", "/approvals/rules/draft", { headers: { [RULES_GRANT_HEADER]: t, [APP_CALL_TOKEN_HEADER]: "x" }, body: deny })).status).toBe(403)
    // On the usual host the edge does not mark the call, so the handler does not serve it.
    const usual = await call("POST", "/approvals/rules/draft", { host: `127.0.0.1:${PORT}`, headers: { [RULES_GRANT_HEADER]: t, origin: `http://127.0.0.1:${PORT}` }, body: deny })
    expect(usual).toMatchObject({ status: 403, body: { error: "panel_only" } })
    expect((await call("POST", "/approvals/rules/draft", { headers: { [RULES_GRANT_HEADER]: t }, body: { ...deny, pad: "x".repeat(20_000) } })).status).toBe(413)
  })

  it("never writes a rule: a prepared and a sent draft leave the seal as it was", async () => {
    const t = { [RULES_GRANT_HEADER]: tokenOf() }
    const before = JSON.stringify(await import("../approvals/rules/seal.js").then(m => m.readRulesSeal(home)))
    await call("POST", "/approvals/rules/draft", { headers: t, body: deny })
    await call("POST", "/approvals/rules/draft/send", { headers: t })
    expect(JSON.stringify(await import("../approvals/rules/seal.js").then(m => m.readRulesSeal(home)))).toBe(before)
  })
})
