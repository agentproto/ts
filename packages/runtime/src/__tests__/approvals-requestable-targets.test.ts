/**
 * Requestable approval targets: a session names a `target`, the daemon
 * validates the payload, builds the text, caps the lifetime and reads the
 * approver from the operator's pin; an agent holding a grant decides it, with
 * proof, never for itself.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { createSessionEventBus } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine, type DelegationGrant } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL, resetApprovalsRegistryForTests } from "../approvals/registry.js"
import { approverFromConfigObject, registerApprovalTools } from "../approvals/tools.js"
import { PULL_REQUEST_MERGE_TARGET } from "../approvals/requestable-targets.js"
import { delegateRefusalCounts, resetDelegateRefusalsForTests } from "../approvals/delegate-refusals.js"
import type { ApprovalApprover, DelegateCaller } from "../approvals/types.js"

const TARGET = PULL_REQUEST_MERGE_TARGET
const SHA = "a".repeat(40)
const PAYLOAD = { repo: "acme/widgets", number: 12, headSha: SHA }
const BRAIN = "operator:brain"
const OTHER = "operator:builder"

/** Sessions the daemon knows: id -> launch operator. */
const operators: Record<string, string> = { sess_req: OTHER, sess_old: BRAIN, sess_new: BRAIN, sess_brain: BRAIN, sess_rogue: "operator:rogue" }

let home: string
let engine: ApprovalsEngine
let pin: ApprovalApprover | undefined
let grantLive: boolean
const clients: Client[] = []

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-requestable-"))
  pin = "agent"
  grantLive = true
  resetDelegateRefusalsForTests()
  engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: createSessionEventBus(),
    channels: [WEB_CLICK_CHANNEL],
    operatorOfSession: id => operators[id],
    resolveDelegation: (operator, target): DelegationGrant | undefined =>
      grantLive && operator === BRAIN && target === TARGET ? { id: "grants[0]" } : undefined,
  })
})

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close()
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
  resetApprovalsRegistryForTests()
})

interface Conn {
  caller?: string
  credential?: string
  delegate?: boolean
}

async function connect({ caller, credential, delegate }: Conn = {}): Promise<Client> {
  const server = new McpServer({ name: "t", version: "0.0.0" })
  registerApprovalTools(server, {
    engine,
    ...(caller ? { callerSessionId: caller } : {}),
    ...(credential ? { credentialSessionId: credential } : {}),
    ...(delegate
      ? { delegate: (id: string): DelegateCaller | undefined => (operators[id] ? { operator: operators[id]! } : undefined) }
      : {}),
    approverOfTarget: () => pin,
  })
  const [ct, st] = InMemoryTransport.createLinkedPair()
  await server.connect(st)
  const c = new Client({ name: "t", version: "0.0.0" })
  await c.connect(ct)
  clients.push(c)
  return c
}

async function call(c: Client, name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  const result = await c.callTool({ name, arguments: args })
  const text = (result.content as Array<{ type: string; text?: string }>).find(x => x.type === "text")?.text
  return JSON.parse(text ?? "{}")
}

const request = (c: Client, extra: Record<string, unknown> = {}, payload: unknown = PAYLOAD) =>
  call(c, "approval_request", { target: TARGET, payload, ...extra })

const decide = (c: Client, id: string, verdict: "approve" | "deny" = "approve") =>
  call(c, "approval_decide_delegated", { id, verdict })

describe("requestable target: what the daemon accepts", () => {
  it("opens a pending request on the target, approver from the pin", async () => {
    const req = await connect({ caller: "sess_req", credential: "sess_req" })
    const rec = await request(req)
    expect(rec.status).toBe("pending")
    expect(rec.target).toBe(TARGET)
    expect(rec.approver).toBe("agent")
    expect(rec.originOperator).toBe(OTHER)
  })

  it("a Desktop call carries the real conversation, and the shared name gets no wake", async () => {
    // The daemon resolves the proven `cc:<id>` before this tool sees the call.
    const real = await connect({ caller: "cc:abc123" })
    const proven = await request(real, { wake: true })
    expect(proven.requestedBy).toEqual({ sessionId: "cc:abc123" })
    expect(proven.wake).toEqual({ sessionId: "cc:abc123" })
    expect(proven.originOperator).toBeUndefined()

    const shared = await connect({ caller: "claude-desktop" })
    const rec = await request(shared, { wake: true }, { ...PAYLOAD, number: 13 })
    expect(rec.status).toBe("pending")
    expect(rec.wake).toBeUndefined()
    expect(rec.wakeSet).toBe(false)
    expect(rec.wakeReason).toBe("shared_identity")
    expect(rec.originOperator).toBeUndefined()
    expect(engine.get(rec.id)?.wake).toBeUndefined()

    // No caller session at all: the wake is dropped and says why.
    const anon = await connect({})
    const none = await request(anon, { wake: true }, { ...PAYLOAD, number: 14 })
    expect(none.wake).toBeUndefined()
    expect(none.wakeSet).toBe(false)
    expect(none.wakeReason).toBe("unidentified")
    // The wake is on by default: with none asked, an unproven caller is still told it gets none.
    expect(await request(anon, {}, { ...PAYLOAD, number: 15 })).toMatchObject({ wakeSet: false, wakeReason: "unidentified" })
  })

  it("refuses a payload outside the schema (extra key, bad sha, another action)", async () => {
    const req = await connect({ caller: "sess_req" })
    expect((await request(req, {}, { ...PAYLOAD, extra: 1 })).error).toMatch(/schema/)
    expect((await request(req, {}, { ...PAYLOAD, headSha: "abc" })).error).toMatch(/schema/)
    expect((await request(req, {}, { ...PAYLOAD, number: "12" })).error).toMatch(/schema/)
    expect((await request(req, {}, { package: "@acme/widgets", version: "1.0.0", action: "npm publish" })).error).toMatch(/schema/)
    expect(engine.list()).toHaveLength(0)
  })

  it("refuses an unknown target", async () => {
    const req = await connect({ caller: "sess_req" })
    const out = await call(req, "approval_request", { target: "action:npm:publish", payload: PAYLOAD })
    expect(out.error).toMatch(/not requestable/)
    expect(engine.list()).toHaveLength(0)
  })

  it("a requester cannot impose the approver", async () => {
    pin = undefined
    const req = await connect({ caller: "sess_req" })
    const rec = await request(req, { approver: "agent", approverOperator: BRAIN })
    expect(rec.approver).toBeUndefined()
    expect(rec.approverOperator).toBeUndefined()
  })

  it("daemon writes kind, title and preview; reach:false is ignored; expiry is capped at 2h", async () => {
    const req = await connect({ caller: "sess_req" })
    const before = Date.now()
    const rec = await request(req, {
      kind: "anything",
      title: "Totally harmless",
      preview: { lie: true },
      reach: false,
      expiresAt: new Date(before + 7 * 24 * 3600_000).toISOString(),
    })
    expect(rec.kind).toBe(TARGET)
    expect(rec.title).toBe(`Merge acme/widgets#12 at ${SHA.slice(0, 12)}`)
    expect(rec.preview).toEqual(PAYLOAD)
    expect(rec.reach).toBeUndefined()
    const ttl = Date.parse(rec.expiresAt) - before
    expect(ttl).toBeLessThanOrEqual(2 * 3600_000 + 1000)
    expect(ttl).toBeGreaterThan(2 * 3600_000 - 5000)
    const none = await request(req)
    expect(Date.parse(none.expiresAt) - before).toBeLessThanOrEqual(2 * 3600_000 + 1000)
  })

  it("pin absent, auto or bypass: no approver, never approved by itself", async () => {
    expect(approverFromConfigObject({}, TARGET)).toBeUndefined()
    for (const mode of ["auto", "bypass"]) {
      expect(approverFromConfigObject({ tools: { modes: { [TARGET]: { mode } } } }, TARGET)).toBeUndefined()
    }
    expect(approverFromConfigObject({ tools: { modes: { [TARGET]: { mode: "approve" } } } }, TARGET)).toBeUndefined()
    expect(approverFromConfigObject({ tools: { modes: { [TARGET]: { mode: "approve", approver: "agent" } } } }, TARGET)).toBe("agent")
    pin = undefined
    const req = await connect({ caller: "sess_req" })
    const rec = await request(req)
    expect(rec.status).toBe("pending")
    const brain = await connect({ caller: "sess_brain", credential: "sess_brain", delegate: true })
    expect((await decide(brain, rec.id)).error).toBe("human_only")
    expect(engine.get(rec.id)?.status).toBe("pending")
  })
})

describe("deciding by delegation", () => {
  it("real grant + pin + request: the brain's decision is accepted, then one consume only", async () => {
    const req = await connect({ caller: "sess_req", credential: "sess_req" })
    const rec = await request(req)
    const brain = await connect({ caller: "sess_brain", credential: "sess_brain", delegate: true })
    const out = await decide(brain, rec.id)
    expect(out.status).toBe("approved")
    expect(out.decision.by).toBe(`delegated:${BRAIN}`)
    const first = await call(req, "approval_consume", { id: rec.id, payload: PAYLOAD })
    expect(first.status).toBe("consumed")
    const second = await call(req, "approval_consume", { id: rec.id, payload: PAYLOAD })
    expect(second.error).toBeDefined()
  })

  it("refuses a declaration without proof, and counts it", async () => {
    const req = await connect({ caller: "sess_req" })
    const rec = await request(req)
    const none = await connect({ caller: "sess_brain", delegate: true })
    expect((await decide(none, rec.id)).error).toBe("not_delegated")
    const wrong = await connect({ caller: "sess_brain", credential: "sess_rogue", delegate: true })
    expect((await decide(wrong, rec.id)).error).toBe("not_delegated")
    const anonymous = await connect({ delegate: true })
    expect((await decide(anonymous, rec.id)).error).toBe("not_delegated")
    expect(engine.get(rec.id)?.status).toBe("pending")
    expect(delegateRefusalCounts().not_delegated_unproven).toBe(3)
  })

  it("refuses a proven caller with another operator", async () => {
    const req = await connect({ caller: "sess_req" })
    const rec = await request(req)
    const rogue = await connect({ caller: "sess_rogue", credential: "sess_rogue", delegate: true })
    expect((await decide(rogue, rec.id)).error).toBe("not_delegated")
  })

  it("refuses self-approval by the same session", async () => {
    const brain = await connect({ caller: "sess_brain", credential: "sess_brain", delegate: true })
    const rec = await request(brain)
    expect((await decide(brain, rec.id)).error).toBe("not_delegated")
    expect(engine.get(rec.id)?.status).toBe("pending")
  })

  it("refuses self-approval after a relay: new session id, same operator", async () => {
    const old = await connect({ caller: "sess_old", credential: "sess_old", delegate: true })
    const rec = await request(old)
    const successor = await connect({ caller: "sess_new", credential: "sess_new", delegate: true })
    expect((await decide(successor, rec.id)).error).toBe("not_delegated")
    expect(engine.get(rec.id)?.status).toBe("pending")
  })

  it("an expired grant gives not_delegated", async () => {
    const req = await connect({ caller: "sess_req" })
    const rec = await request(req)
    grantLive = false
    const brain = await connect({ caller: "sess_brain", credential: "sess_brain", delegate: true })
    expect((await decide(brain, rec.id)).error).toBe("not_delegated")
  })

  it("a human and the delegate together: one wins, the other gets not_pending", async () => {
    const req = await connect({ caller: "sess_req" })
    const rec = await request(req)
    const brain = await connect({ caller: "sess_brain", credential: "sess_brain", delegate: true })
    await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "9.9.9.9", userAgent: "vitest" })
    expect((await decide(brain, rec.id)).error).toBe("not_pending")
    // The same content from the same session finds the request it already has: another pull request opens a new one.
    const rec2 = await request(req, {}, { ...PAYLOAD, number: 13 })
    expect((await decide(brain, rec2.id)).status).toBe("approved")
    await expect(
      engine.decideByChannel(rec2.id, "deny", WEB_CLICK_CHANNEL, { ipAddress: "9.9.9.9", userAgent: "vitest" }),
    ).rejects.toThrow()
  })
})
