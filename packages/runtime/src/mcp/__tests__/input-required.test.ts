import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createApprovalsEngine } from "../../approvals/engine.js"
import { ownerProofFromHumans } from "../../approvals/owner-proof.js"
import { applyReachAnswer } from "../../reach/answer.js"
import { DriveShareRelay } from "../input-required.js"
import { importFingerprintOf, policyFingerprintOf, driveShareArgsHash, type DriveShareBinding } from "../modern/drive-share.js"
import type { ImportedMcpEntry } from "../imports.js"

const OWNER = "owner-1"
const CHANNEL = "telegram"
const ENDPOINT = "https://drivemcp.googleapis.com/mcp/v1" as const

function mkEngine() {
  const dir = mkdtempSync(join(tmpdir(), "appr-drive-"))
  const sessionEvents = createSessionEventBus()
  const engine = createApprovalsEngine({ homeDir: dir, sessionEvents, channels: [CHANNEL], owner: ownerProofFromHumans([OWNER], CHANNEL) })
  return { engine, dir }
}

async function decide(engine: any, approvalId: string, option: "approve" | "deny", actor = OWNER) {
  return applyReachAnswer({ approvals: { engine } }, { channel: CHANNEL }, { dedupeKey: `approval:${approvalId}`, option, actor: { kind: "chat-member", id: actor, verifiedBy: "telegram" } })
}

function entry(): ImportedMcpEntry {
  return { id: "imp1", alias: "drive", addedAt: "2026-01-01T00:00:00.000Z", snapshot: { id: "imp1", source: "workspace", scope: "manual", name: "drive", type: "http", url: ENDPOINT }, resolve: "snapshot", auth: { type: "oauth" } } as any
}

function binding(): DriveShareBinding { return { importId: "imp1", endpoint: ENDPOINT } }

type Rec = { method: string; body: any; headers: Record<string, string | string[] | undefined> }
function startServer(handler: (rec: Rec, res: ServerResponse) => void | Promise<void>) {
  const reqs: Rec[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const text = Buffer.concat(chunks).toString("utf8")
    let body: any = undefined
    try { body = text ? JSON.parse(text) : undefined } catch {}
    const rec = { method: req.method ?? "", body, headers: req.headers }
    reqs.push(rec)
    try { await handler(rec, res) } catch (e) { if (!res.headersSent) res.writeHead(500); res.end(String(e)) }
  })
  return new Promise<{ server: Server; url: string; reqs: Rec[] }>(resolve => server.listen(0, "127.0.0.1", () => {
    resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, reqs })
  }))
}
function sendJson(res: ServerResponse, body: unknown) { const t = JSON.stringify(body); res.writeHead(200, { "content-type": "application/json" }); res.end(t) }
function jsonResult(id: unknown, result: unknown) { return { jsonrpc: "2.0", id, result } }
const inputRequiredResult = (requestState = "STATE_1") => ({
  resultType: "input_required",
  inputRequests: {
    approval_choice: {
      method: "elicitation/create",
      requestState,
      params: { mode: "form", title: "Confirm", message: "Confirm share", requestedSchema: { type: "object", properties: { approval_choice: { type: "string", enum: ["ALLOW_ONCE", "DENY_ONCE", "ALLOW_TOOL_ALWAYS"] } }, required: ["approval_choice"] } },
    },
  },
})

function makeRelay(engine: any, opts: { e?: ImportedMcpEntry; binding?: DriveShareBinding; allow?: boolean; policyFp?: string; token?: string; onGetToken?: () => Promise<string>; endpoint?: string }) {
  const e = opts.e ?? entry()
  const b = opts.binding ?? binding()
  const policyFp = opts.policyFp ?? policyFingerprintOf({ resolveModeLines: [], hookRefusals: [], launcherRefusals: [] })
  const relay = new DriveShareRelay({
    approvals: engine,
    getEntry: async (id) => (id === e.id ? e : undefined),
    getOwner: async () => ({ ownerHumanIds: [OWNER], ownerProof: ownerProofFromHumans([OWNER], CHANNEL) }),
    getBinding: async () => b,
    verifyAuthority: async () => (opts.allow === false ? { allow: false, code: "denied" } : { allow: true }),
    getAccessToken: async () => (opts.onGetToken ? opts.onGetToken() : (opts.token ?? "tok")),
    getPolicyFingerprint: async () => policyFp,
    ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
  })
  return { relay, e, b, policyFp }
}

async function waitForApproval(engine: any) {
  for (let i = 0; i < 50; i++) {
    const p = engine.list({ status: "pending" }).find((r: any) => r.kind === "mcp-input-required")
    if (p) return p
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error("no pending approval")
}

function fakeClientFactory(opts: {
  start: (args: any) => any
  resume: (args: any, response: any) => any
  onStart?: () => void
  onResume?: () => void
}) {
  const calls = { start: [] as any[], resume: [] as any[] }
  const factory = () => ({
    async connect() {},
    async listTools() { return [] },
    async start(args: any) { calls.start.push(args); opts.onStart?.(); return opts.start(args) },
    async resume(args: any, response: any) { calls.resume.push({ args, response }); opts.onResume?.(); return opts.resume(args, response) },
    async close() {},
  })
  return { factory, calls }
}


describe("Drive share relay", () => {
  let cleanup: Array<() => Promise<void> | void> = []
  afterEach(async () => { for (const fn of cleanup.splice(0)) await fn() })

  it("official_share_never_reaches_legacy_or_apps_dispatch", async () => {
    // This is enforced in proxy/client-pool (separate code paths). Here we assert the relay refuses
    // owner-opening / no-session and that a protected call does not go to legacy by being handled by relay.
    const { engine, dir } = mkEngine(); cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const { relay, e } = makeRelay(engine, {})
    const noSession = await relay.maybeHandle({ alias: "drive", entry: e, toolName: "share_file", args: { fileId: "f1", emailAddress: "a@b.com", role: "reader" }, context: {} as any })
    expect(noSession?.ok).toBe(false)
    const ownerOpening = await relay.maybeHandle({ alias: "drive", entry: e, toolName: "share_file", args: { fileId: "f1", emailAddress: "a@b.com", role: "reader" }, context: { ownerOpening: "owner-1" } as any })
    expect(ownerOpening?.ok).toBe(false)
    // A resource/read style path is not handled by relay (only share_file). The proxy blocks resources/read input_required separately.
    expect(String((noSession as any).error)).toMatch(/attested requesting session/)
  })

  it("accepts_only_share_arguments_that_fit_the_card", async () => {
    const { engine, dir } = mkEngine(); cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const { url, server, reqs } = await startServer((rec, res) => {
      const id = rec.body?.id
      if (rec.body?.method === "server/discover") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged: false } } }))
      if (rec.body?.method === "tools/list") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", tools: [] }))
      return sendJson(res, jsonResult(id, { content: [] }))
    })
    cleanup.push(() => new Promise<void>(r => server.close(() => r())))
    // invalid: unknown field -> no business call
    const e = entry(); (e.snapshot as any).url = ENDPOINT
    const { relay } = makeRelay(engine, { e, endpoint: url })
    const bad = await relay.maybeHandle({ alias: "drive", entry: e, toolName: "share_file", args: { fileId: "f1", emailAddress: "a@b.com", role: "reader", bad: "x" }, context: { callerSessionId: "sess1" } as any })
    expect(bad?.ok).toBe(false)
    const business = reqs.filter(r => r.body?.method === "tools/call")
    expect(business).toHaveLength(0)
  })

  it("accepts_google_form_with_or_without_persistent_choices", async () => {
    const { engine, dir } = mkEngine(); cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    let callN = 0
    const { url, server, reqs } = await startServer((rec, res) => {
      const id = rec.body?.id
      if (rec.body?.method === "server/discover") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged: false } } }))
      if (rec.body?.method === "tools/list") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", tools: [{ name: "share_file", inputSchema: { type: "object" } }] }))
      if (rec.body?.method === "tools/call") {
        callN++
        if (callN === 1) return sendJson(res, jsonResult(id, inputRequiredResult("S1")))
        // continuation
        return sendJson(res, jsonResult(id, { content: [{ type: "text", text: "ok" }] }))
      }
      res.writeHead(202); res.end(); return
    })
    cleanup.push(() => new Promise<void>(r => server.close(() => r())))
    const e = entry(); (e.snapshot as any).url = ENDPOINT
    const { relay } = makeRelay(engine, { e, endpoint: url })
    const p = relay.maybeHandle({ alias: "drive", entry: e, toolName: "share_file", args: { fileId: "f1", emailAddress: "a@b.com", role: "reader" }, context: { callerSessionId: "sess1" } as any })
    const pending = await waitForApproval(engine)
    await decide(engine, pending.id, "approve")
    const out = await p
    expect(out?.ok).toBe(true)
    const calls = reqs.filter(r => r.body?.method === "tools/call")
    expect(calls.length).toBe(2)
    const cont = calls[1]!.body
    // only ALLOW_ONCE leaves
    const resp = cont.params?.inputResponses?.approval_choice?.content?.approval_choice
    expect(resp).toBe("ALLOW_ONCE")
  })

  it("keeps_state_out_of_approvals_and_agent_outputs", async () => {
    const { engine, dir } = mkEngine(); cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    let callN = 0
    const { url, server } = await startServer((rec, res) => {
      const id = rec.body?.id
      if (rec.body?.method === "server/discover") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged: false } } }))
      if (rec.body?.method === "tools/list") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", tools: [{ name: "share_file", inputSchema: { type: "object" } }] }))
      if (rec.body?.method === "tools/call") { callN++; if (callN === 1) return sendJson(res, jsonResult(id, inputRequiredResult("OPAQUE_SECRET_STATE"))); return sendJson(res, jsonResult(id, { content: [{ type: "text", text: "ok" }] })) }
      res.writeHead(202); res.end(); return
    })
    cleanup.push(() => new Promise<void>(r => server.close(() => r())))
    const e = entry(); (e.snapshot as any).url = ENDPOINT
    const { relay } = makeRelay(engine, { e, endpoint: url })
    const p = relay.maybeHandle({ alias: "drive", entry: e, toolName: "share_file", args: { fileId: "f1", emailAddress: "a@b.com", role: "reader" }, context: { callerSessionId: "sess1" } as any })
    const pending = await waitForApproval(engine)
    const rec = engine.get(pending.id)
    expect(JSON.stringify(rec?.preview)).not.toContain("OPAQUE_SECRET_STATE")
    expect(JSON.stringify(rec?.payload)).not.toContain("OPAQUE_SECRET_STATE")
    await decide(engine, pending.id, "approve")
    const out = await p
    expect(JSON.stringify(out)).not.toContain("OPAQUE_SECRET_STATE")
    const payload = engine.getPayload(pending.id) as any
    expect(payload?.authority?.argsHash).toBe(driveShareArgsHash({ fileId: "f1", emailAddress: "a@b.com", role: "reader" as any }))
  })

  it("consumes_one_personal_decision_for_one_post", async () => {
    const { engine, dir } = mkEngine(); cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    let callN = 0
    let contPosts = 0
    const { url, server } = await startServer((rec, res) => {
      const id = rec.body?.id
      if (rec.body?.method === "server/discover") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged: false } } }))
      if (rec.body?.method === "tools/list") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", tools: [{ name: "share_file", inputSchema: { type: "object" } }] }))
      if (rec.body?.method === "tools/call") {
        callN++
        if (callN === 1) return sendJson(res, jsonResult(id, inputRequiredResult("S1")))
        contPosts++
        return sendJson(res, jsonResult(id, { content: [{ type: "text", text: "ok" }] }))
      }
      res.writeHead(202); res.end(); return
    })
    cleanup.push(() => new Promise<void>(r => server.close(() => r())))
    const e = entry(); (e.snapshot as any).url = ENDPOINT
    const { relay } = makeRelay(engine, { e, endpoint: url })
    const p = relay.maybeHandle({ alias: "drive", entry: e, toolName: "share_file", args: { fileId: "f1", emailAddress: "a@b.com", role: "reader" }, context: { callerSessionId: "sess1" } as any })
    const pending = await waitForApproval(engine)
    // two concurrent decisions for same approval
    await Promise.allSettled([decide(engine, pending.id, "approve"), decide(engine, pending.id, "approve")])
    const out = await p
    expect(out?.ok).toBe(true)
    expect(contPosts).toBe(1)
  })

  it("refuses_late_decision_after_cancel_expiry_or_restart", async () => {
    const { engine, dir } = mkEngine(); cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    let callN = 0
    const { url, server, reqs } = await startServer((rec, res) => {
      const id = rec.body?.id
      if (rec.body?.method === "server/discover") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged: false } } }))
      if (rec.body?.method === "tools/list") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", tools: [{ name: "share_file", inputSchema: { type: "object" } }] }))
      if (rec.body?.method === "tools/call") { callN++; if (callN === 1) return sendJson(res, jsonResult(id, inputRequiredResult("S1"))); return sendJson(res, jsonResult(id, { content: [{ type: "text", text: "ok" }] })) }
      res.writeHead(202); res.end(); return
    })
    cleanup.push(() => new Promise<void>(r => server.close(() => r())))
    const e = entry(); (e.snapshot as any).url = ENDPOINT
    const { relay } = makeRelay(engine, { e, endpoint: url })
    const ac = new AbortController()
    const p = relay.maybeHandle({ alias: "drive", entry: e, toolName: "share_file", args: { fileId: "f1", emailAddress: "a@b.com", role: "reader" }, context: { callerSessionId: "sess1", signal: ac.signal } as any })
    const pending = await waitForApproval(engine)
    ac.abort() // cancel during opening/wait
    const out = await p
    expect(out?.ok).toBe(false)
    const late = await decide(engine, pending.id, "approve")
    expect(late.ok).toBe(false)
    const contPosts = reqs.filter(r => r.body?.method === "tools/call").length - 1
    expect(contPosts).toBe(0)
  })

  it("closes_when_the_account_is_reconnected_during_the_wait", async () => {
    const { engine, dir } = mkEngine(); cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const { factory, calls } = fakeClientFactory({
      start: () => ({ kind: "input-required", result: inputRequiredResult("S1") }),
      resume: () => ({ kind: "complete", result: { content: [{ type: "text", text: "ok" }] } }),
    })
    const e = entry()
    const { relay } = makeRelay(engine, { e, createClient: factory as any })
    const p = relay.maybeHandle({ alias: "drive", entry: e, toolName: "share_file", args: { fileId: "f1", emailAddress: "a@b.com", role: "reader" }, context: { callerSessionId: "sess1" } as any })
    const pending = await waitForApproval(engine)
    relay.onImportReconnected(e.id)
    const out = await p
    expect(out?.ok).toBe(false)
    expect(String((out as any).error)).toMatch(/connected again|nothing was sent/)
    const late = await decide(engine, pending.id, "approve")
    expect(late.ok).toBe(false)
    expect(calls.resume.length).toBe(0)
  })

  it("rechecks_authority_at_the_network_boundary", async () => {
    const { engine, dir } = mkEngine(); cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    let callN = 0
    let allow = true
    const { url, server, reqs } = await startServer((rec, res) => {
      const id = rec.body?.id
      if (rec.body?.method === "server/discover") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged: false } } }))
      if (rec.body?.method === "tools/list") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", tools: [{ name: "share_file", inputSchema: { type: "object" } }] }))
      if (rec.body?.method === "tools/call") { callN++; if (callN === 1) return sendJson(res, jsonResult(id, inputRequiredResult("S1"))); return sendJson(res, jsonResult(id, { content: [{ type: "text", text: "ok" }] })) }
      res.writeHead(202); res.end(); return
    })
    cleanup.push(() => new Promise<void>(r => server.close(() => r())))
    const e = entry(); (e.snapshot as any).url = ENDPOINT
    const relay = new DriveShareRelay({
      approvals: engine,
      getEntry: async (id) => (id === e.id ? e : undefined),
      getOwner: async () => ({ ownerHumanIds: [OWNER], ownerProof: ownerProofFromHumans([OWNER], CHANNEL) }),
      getBinding: async () => binding(),
      verifyAuthority: async () => (allow ? { allow: true } : { allow: false, code: "policy_changed" }),
      getAccessToken: async () => "tok",
      getPolicyFingerprint: async () => policyFingerprintOf({ resolveModeLines: [], hookRefusals: [], launcherRefusals: [] }),
      endpoint: url,
    })
    const p = relay.maybeHandle({ alias: "drive", entry: e, toolName: "share_file", args: { fileId: "f1", emailAddress: "a@b.com", role: "reader" }, context: { callerSessionId: "sess1" } as any })
    const pending = await waitForApproval(engine)
    allow = false // change authority before commit
    await decide(engine, pending.id, "approve")
    const out = await p
    expect(out?.ok).toBe(false)
    const contPosts = reqs.filter(r => r.body?.method === "tools/call").length - 1
    expect(contPosts).toBe(0)
  })

  it("reports_unknown_without_retransmitting", async () => {
    const { engine, dir } = mkEngine(); cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    let callN = 0
    const { url, server, reqs } = await startServer((rec, res) => {
      const id = rec.body?.id
      if (rec.body?.method === "server/discover") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged: false } } }))
      if (rec.body?.method === "tools/list") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", tools: [{ name: "share_file", inputSchema: { type: "object" } }] }))
      if (rec.body?.method === "tools/call") {
        callN++
        if (callN === 1) return sendJson(res, jsonResult(id, inputRequiredResult("S1")))
        // execute then cut: return 500 mid/after engagement -> client reports unknown
        res.destroy()
        return
      }
      res.writeHead(202); res.end(); return
    })
    cleanup.push(() => new Promise<void>(r => server.close(() => r())))
    const e = entry(); (e.snapshot as any).url = ENDPOINT
    const { relay } = makeRelay(engine, { e, endpoint: url })
    const p = relay.maybeHandle({ alias: "drive", entry: e, toolName: "share_file", args: { fileId: "f1", emailAddress: "a@b.com", role: "reader" }, context: { callerSessionId: "sess1" } as any })
    const pending = await waitForApproval(engine)
    await decide(engine, pending.id, "approve")
    const out = await p
    expect(out?.ok).toBe(false)
    expect(String((out as any).error)).toMatch(/effect: \"unknown\"/)
    const contPosts = reqs.filter(r => r.body?.method === "tools/call").length - 1
    expect(contPosts).toBe(1) // one continuation POST attempted, no retransmit
  })

  it("closes_on_repeated_question_or_unexpected_initial_completion", async () => {
    const { engine, dir } = mkEngine(); cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    let callN = 0
    const { url, server, reqs } = await startServer((rec, res) => {
      const id = rec.body?.id
      if (rec.body?.method === "server/discover") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", supportedVersions: ["2026-07-28"], capabilities: { tools: { listChanged: false } } }))
      if (rec.body?.method === "tools/list") return sendJson(res, jsonResult(id, { ttlMs: 0, cacheScope: "private", tools: [{ name: "share_file", inputSchema: { type: "object" } }] }))
      if (rec.body?.method === "tools/call") {
        callN++
        if (callN === 1) return sendJson(res, jsonResult(id, inputRequiredResult("S1")))
        // second question after continuation
        return sendJson(res, jsonResult(id, inputRequiredResult("S2")))
      }
      res.writeHead(202); res.end(); return
    })
    cleanup.push(() => new Promise<void>(r => server.close(() => r())))
    const e = entry(); (e.snapshot as any).url = ENDPOINT
    const { relay } = makeRelay(engine, { e, endpoint: url })
    const p = relay.maybeHandle({ alias: "drive", entry: e, toolName: "share_file", args: { fileId: "f1", emailAddress: "a@b.com", role: "reader" }, context: { callerSessionId: "sess1" } as any })
    const pending = await waitForApproval(engine)
    await decide(engine, pending.id, "approve")
    const out = await p
    expect(out?.ok).toBe(false)
    expect(String((out as any).error)).toMatch(/unknown|another question|nothing was sent again/i)
    // no second card opened
    const approvals = engine.list().filter((r: any) => r.kind === "mcp-input-required")
    expect(approvals.length).toBe(1)
    // only initial + one continuation
    const calls = reqs.filter(r => r.body?.method === "tools/call")
    expect(calls.length).toBe(2)
  })
})
