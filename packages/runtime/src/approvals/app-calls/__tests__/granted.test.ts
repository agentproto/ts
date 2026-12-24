/**
 * One card under an `ask` rule: the app's own yes, named by the call, is held for that call.
 * Real engine, real rules, real request opened with a call token, real `authorizeAppTool`.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { ToolHandle } from "@agentproto/tool"
import { z } from "zod"
import { createSessionEventBus } from "../../../sessions/event-bus.js"
import { authorizeAppTool } from "../../../apps/tool-approval.js"
import { createCallGate } from "../../call-gate/gate.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../../engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../../registry.js"
import { parseRulesBlock } from "../../rules/parse.js"
import type { RulesInput } from "../../rules/types.js"
import { consumeWithCallToken, openWithCallToken } from "../open.js"
import { clearCallTokens, mintCallToken } from "../tokens.js"

const APP = "@example/notes"
const A = "app:@example/notes/send_request"
const B = "app:@example/notes/send"
const DECLARED = { categories: { "send-draft": "outbound" as const }, controls: ["send-draft"] }
const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const askOwner = { decision: "ask", approver: ["owner"] }
const tool = { id: "send", name: "Send", description: "", version: "1", approval: "always", mutates: ["mail"], metadata: {}, timeoutMs: 1000, inputs: { type: "object", properties: { approvalId: { type: "string" } } } } as unknown as ToolHandle

let home: string
let engines: ApprovalsEngine[]
let rules: RulesInput
const operators: Record<string, string> = { sess_a: "operator:writer", sess_b: "operator:writer" }

function boot(): { engine: ApprovalsEngine; gate: ReturnType<typeof createCallGate> } {
  const engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL], appManifest: id => (id === APP ? DECLARED : undefined) })
  engines.push(engine)
  const gate = createCallGate({
    loadRules: async () => ({ input: rules, sealMissing: false }),
    chainOf: id => ({ agent: id !== undefined && operators[id] ? { operator: operators[id]! } : {}, launchers: [] }),
    attestedOperatorOf: id => (id !== undefined ? operators[id] : undefined),
    findApprovalForCall: q => engine.findApprovalForCall(q),
    findRefusal: q => engine.findRefusal(q),
  })
  return { engine, gate }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "granted-"))
  engines = []
  rules = sealed({ defaults: { rules: { [B]: askOwner } } })
  clearCallTokens()
})
afterEach(() => {
  for (const e of engines) e.dispose()
  clearCallTokens()
  rmSync(home, { recursive: true, force: true })
})

let n = 0
/** Tool A's call opens a request about tool B, as the app does; returns its id. */
async function openAbout(engine: ApprovalsEngine, gate: ReturnType<typeof createCallGate>, over: { sessionId?: string; proved?: boolean; target?: string } = {}): Promise<string> {
  const sessionId = over.sessionId ?? "sess_a"
  const { token } = mintCallToken({ appId: APP, toolId: "send_request", sessionId, sessionProved: over.proved ?? true, gateCall: { site: "app", target: A, payload: { n: 1 }, sessionId, declaredDefault: "always", mutates: true } })
  const r = await openWithCallToken(token, { kind: "send-draft", title: `Send ${++n}`, payload: { draft: n }, target: over.target ?? B }, engine, gate)
  expect(r.body).toMatchObject({})
  if (r.status !== 201) throw new Error(JSON.stringify(r.body))
  return (r.body as { id: string }).id
}
const yes = (engine: ApprovalsEngine, id: string) => engine.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test" })
const cards = (engine: ApprovalsEngine) => engine.list().filter(r => r.kind.startsWith("app-tool:"))

/** The call of tool B: the outcome is the id it held, or the card it opened (that times out here: nobody answers). */
async function callB(engine: ApprovalsEngine, gate: ReturnType<typeof createCallGate>, args: Record<string, unknown>, over: { linkSession?: string | null; sessionId?: string; tool?: ToolHandle } = {}): Promise<{ held?: string; error?: string }> {
  const sessionId = over.sessionId ?? "sess_a"
  let held: string | undefined
  const linkSession = over.linkSession === null ? undefined : over.linkSession ?? sessionId
  try {
    await authorizeAppTool(over.tool ?? tool, APP, args, {
      approvals: engine as never, callGate: gate, callerSessionId: sessionId, timeoutMs: 40,
      ...(linkSession !== undefined ? { linkSession, onHeld: id => { held = id } } : {}),
    })
  } catch (err) {
    return { error: (err as Error).message }
  }
  return held !== undefined ? { held } : {}
}

describe("a call that names the app's own yes", () => {
  it("holds it: no card of the daemon, the record is reserved for the session", async () => {
    const { engine, gate } = boot()
    const id = await openAbout(engine, gate)
    await yes(engine, id)
    expect(await callB(engine, gate, { approvalId: id })).toEqual({ held: id })
    expect(cards(engine)).toHaveLength(0)
    expect(engine.get(id)?.reservedFor).toMatchObject({ sessionId: "sess_a" })
  })

  const refused: Array<[string, (e: ApprovalsEngine, g: ReturnType<typeof createCallGate>) => Promise<{ args: Record<string, unknown>; over?: { linkSession?: string | null; sessionId?: string } }>]> = [
    ["no name, even with one valid approval", async (e, g) => { const id = await openAbout(e, g); await yes(e, id); return { args: {} } }],
    ["a name that is not a string", async (e, g) => { const id = await openAbout(e, g); await yes(e, id); return { args: { approvalId: { id } } } }],
    ["an unknown name", async (e, g) => { const id = await openAbout(e, g); await yes(e, id); return { args: { approvalId: "apr_nothing" } } }],
    ["a request still pending", async (e, g) => ({ args: { approvalId: await openAbout(e, g) } })],
    ["a request refused", async (e, g) => { const id = await openAbout(e, g); await e.decideByChannel(id, "deny", WEB_CLICK_CHANNEL, { ipAddress: "127.0.0.1", userAgent: "test" }); return { args: { approvalId: id } } }],
    ["a request already consumed", async (e, g) => { const id = await openAbout(e, g); await yes(e, id); const tok = mintCallToken({ appId: APP, toolId: "send", sessionId: "sess_a", sessionProved: true }); e.consume(id, { sessionId: "sess_a" }, { draft: n }); void tok; return { args: { approvalId: id } } }],
    ["a request about another tool", async (e, g) => { rules = sealed({ defaults: { rules: { [B]: askOwner, "app:@example/notes/other": askOwner } } }); const id = await openAbout(e, g, { target: "app:@example/notes/other" }); await yes(e, id); return { args: { approvalId: id } } }],
    ["a request of another session", async (e, g) => { const id = await openAbout(e, g, { sessionId: "sess_b" }); await yes(e, id); return { args: { approvalId: id } } }],
    ["a request opened by a session that was only declared", async (e, g) => { const id = await openAbout(e, g, { proved: false }); await yes(e, id); return { args: { approvalId: id } } }],
    ["a call whose driver cannot consume (no link offered)", async (e, g) => { const id = await openAbout(e, g); await yes(e, id); return { args: { approvalId: id }, over: { linkSession: null } } }],
    ["a rule that changed since the request opened", async (e, g) => { const id = await openAbout(e, g); await yes(e, id); rules = sealed({ defaults: { rules: { [B]: { decision: "ask", approver: ["supervisor", "owner"] } } } }); return { args: { approvalId: id } } }],
    ["a rule that did not exist when the request opened", async (e, g) => { rules = sealed({ defaults: { rules: {} } }); const id = await openAbout(e, g); await yes(e, id); rules = sealed({ defaults: { rules: { [B]: askOwner } } }); return { args: { approvalId: id } } }],
  ]
  it.each(refused)("gets the daemon's own card: %s", async (_name, setup) => {
    const { engine, gate } = boot()
    const { args, over } = await setup(engine, gate)
    const out = await callB(engine, gate, args, over)
    expect(out.held).toBeUndefined()
    expect(out.error).toMatch(/approval (expired|timed out)/)
    expect(cards(engine)).toHaveLength(1)
  })

  it("an approval from the app's own request, expired, is no link", async () => {
    const { engine, gate } = boot()
    const { token } = mintCallToken({ appId: APP, toolId: "send_request", sessionId: "sess_a", sessionProved: true, gateCall: { site: "app", target: A, payload: {}, sessionId: "sess_a", declaredDefault: "always", mutates: true } })
    const r = await openWithCallToken(token, { kind: "send-draft", title: "x", payload: { d: 1 }, target: B, expiresAt: new Date(Date.now() + 60).toISOString() }, engine, gate)
    const id = (r.body as { id: string }).id
    await yes(engine, id)
    await new Promise(res => setTimeout(res, 120))
    expect((await callB(engine, gate, { approvalId: id })).held).toBeUndefined()
  })
})

describe("held for one call", () => {
  it("is consumed by the call that holds it, by no other call of the session, once", async () => {
    const { engine, gate } = boot()
    const id = await openAbout(engine, gate)
    await yes(engine, id)
    expect((await callB(engine, gate, { approvalId: id })).held).toBe(id)
    const mine = mintCallToken({ appId: APP, toolId: "send", sessionId: "sess_a", sessionProved: true, reservedApprovalId: id }).token
    const other = mintCallToken({ appId: APP, toolId: "send", sessionId: "sess_a", sessionProved: true }).token
    const content = { draft: n }
    expect(await consumeWithCallToken(other, id, content, engine)).toMatchObject({ status: 403, body: { error: "approval_reserved" } })
    expect(engine.get(id)?.consumedAt).toBeUndefined()
    expect((await consumeWithCallToken(mine, id, content, engine)).status).toBe(200)
    expect((await consumeWithCallToken(mine, id, content, engine)).status).not.toBe(200)
  })

  it("two simultaneous calls naming the same approval: one holds it, the other opens its card", async () => {
    const { engine, gate } = boot()
    const id = await openAbout(engine, gate)
    await yes(engine, id)
    const [x, y] = await Promise.all([callB(engine, gate, { approvalId: id }), callB(engine, gate, { approvalId: id })])
    expect([x.held, y.held].filter(Boolean)).toEqual([id])
    expect(cards(engine)).toHaveLength(1)
  })

  it("a second call naming the same approval after the first holds it gets a card", async () => {
    const { engine, gate } = boot()
    const id = await openAbout(engine, gate)
    await yes(engine, id)
    expect((await callB(engine, gate, { approvalId: id })).held).toBe(id)
    expect((await callB(engine, gate, { approvalId: id })).error).toMatch(/approval (expired|timed out)/)
    expect(cards(engine)).toHaveLength(1)
  })

  it("three approvals for the same target, three calls naming them: no extra card, three effects", async () => {
    const { engine, gate } = boot()
    const ids: string[] = []
    for (let i = 0; i < 3; i++) { const id = await openAbout(engine, gate); await yes(engine, id); ids.push(id) }
    const outs = [] as Array<{ held?: string }>
    for (const id of ids) outs.push(await callB(engine, gate, { approvalId: id }))
    expect(outs.map(o => o.held)).toEqual(ids)
    expect(cards(engine)).toHaveLength(0)
    for (const id of ids) {
      const tok = mintCallToken({ appId: APP, toolId: "send", sessionId: "sess_a", sessionProved: true, reservedApprovalId: id }).token
      expect((await consumeWithCallToken(tok, id, engine.getPayload(id), engine)).status).toBe(200)
    }
  })

  it("survives a restart: the new engine on the same folder still finds it reserved", async () => {
    const first = boot()
    const id = await openAbout(first.engine, first.gate)
    await yes(first.engine, id)
    expect((await callB(first.engine, first.gate, { approvalId: id })).held).toBe(id)
    first.engine.dispose()
    const second = boot()
    expect(second.engine.get(id)?.reservedFor).toMatchObject({ sessionId: "sess_a" })
    expect((await callB(second.engine, second.gate, { approvalId: id })).held).toBeUndefined()
  })

  it("is given back when the tool never started, and not by another session", async () => {
    const { engine, gate } = boot()
    const id = await openAbout(engine, gate)
    await yes(engine, id)
    expect((await callB(engine, gate, { approvalId: id })).held).toBe(id)
    expect(engine.releaseReserved(id, "sess_b")).toBe(false)
    expect(engine.releaseReserved(id, "sess_a")).toBe(true)
    expect(engine.get(id)?.reservedFor).toBeUndefined()
    expect((await callB(engine, gate, { approvalId: id })).held).toBe(id)
  })
})

describe("the rule at the call decides first", () => {
  it("a rule that became allow lets the call through and leaves the approval unspent and unheld", async () => {
    const { engine, gate } = boot()
    const id = await openAbout(engine, gate)
    await yes(engine, id)
    rules = sealed({ defaults: { rules: { [B]: "allow" } } })
    expect(await callB(engine, gate, { approvalId: id })).toEqual({})
    expect(engine.get(id)).toMatchObject({ status: "approved" })
    expect(engine.get(id)?.reservedFor).toBeUndefined()
    expect(cards(engine)).toHaveLength(0)
  })

  it("a rule that became deny refuses the call, whatever approval is named", async () => {
    const { engine, gate } = boot()
    const id = await openAbout(engine, gate)
    await yes(engine, id)
    rules = sealed({ defaults: { rules: { [B]: "deny" } } })
    expect((await callB(engine, gate, { approvalId: id })).error).toBeTruthy()
    expect(engine.get(id)?.reservedFor).toBeUndefined()
  })
})

describe("the tool must declare approvalId as a top-level input", () => {
  const variant = (extra: Record<string, unknown>): ToolHandle => ({ ...(tool as object), inputs: undefined, ...extra }) as unknown as ToolHandle
  const refusedCases: Array<[string, ToolHandle]> = [
    ["no schema at all", variant({})],
    ["a JSON schema without it", variant({ inputs: { type: "object", properties: { to: { type: "string" } } } })],
    ["a JSON schema that only nests it", variant({ inputs: { type: "object", properties: { opts: { type: "object", properties: { approvalId: { type: "string" } } } } } })],
    ["a zod schema without it", variant({ inputSchema: z.object({ to: z.string() }) })],
    ["a zod schema that cannot be read (piped)", variant({ inputSchema: z.object({ approvalId: z.string() }).transform(x => x) })],
    ["a schema that throws when read", variant({ inputSchema: { get shape(): never { throw new Error("no") } } })],
  ]
  it.each(refusedCases)("%s: the daemon's card, the approval intact", async (_n, t) => {
    const { engine, gate } = boot()
    const id = await openAbout(engine, gate)
    await yes(engine, id)
    const out = await callB(engine, gate, { approvalId: id }, { tool: t })
    expect(out.held).toBeUndefined()
    expect(out.error).toMatch(/approval (expired|timed out)/)
    expect(cards(engine)).toHaveLength(1)
    expect(engine.get(id)).toMatchObject({ status: "approved" })
    expect(engine.get(id)?.reservedFor).toBeUndefined()
  })

  const linkedCases: Array<[string, ToolHandle]> = [
    ["a zod object schema", variant({ inputSchema: z.object({ approvalId: z.string().optional(), to: z.string() }) })],
    ["a JSON schema in inputs", variant({ inputs: { type: "object", properties: { approvalId: { type: "string" } } } })],
  ]
  it.each(linkedCases)("%s: linked", async (_n, t) => {
    const { engine, gate } = boot()
    const id = await openAbout(engine, gate)
    await yes(engine, id)
    expect((await callB(engine, gate, { approvalId: id }, { tool: t })).held).toBe(id)
    expect(cards(engine)).toHaveLength(0)
  })
})

describe("the request must come from the app, with a verified source", () => {
  it("same app, target, session and rule ids but opened without a call token: the daemon's card", async () => {
    const { engine, gate } = boot()
    const viaToken = await openAbout(engine, gate)
    const template = engine.get(viaToken)!
    const plain = engine.request(
      { kind: "send-draft", title: "plain", preview: {}, payload: { draft: 99 }, target: B, appId: APP, facts: { control: "service", responders: [{ who: "owner" }] }, intake: { operationId: "op_plain_x", reuse: true, policyRuleIds: template.policyRuleIds } } as never,
      { sessionId: "sess_a" },
    )
    expect(plain.policyRuleIds).toEqual(template.policyRuleIds)
    expect(plain.source?.verified).not.toBe(true)
    await yes(engine, plain.id)
    const out = await callB(engine, gate, { approvalId: plain.id })
    expect(out.held).toBeUndefined()
    expect(engine.get(plain.id)?.reservedFor).toBeUndefined()
  })
})

describe("a held approval is held on every route", () => {
  async function held(): Promise<{ engine: ApprovalsEngine; gate: ReturnType<typeof createCallGate>; id: string; payload: unknown }> {
    const { engine, gate } = boot()
    const id = await openAbout(engine, gate)
    await yes(engine, id)
    expect((await callB(engine, gate, { approvalId: id })).held).toBe(id)
    return { engine, gate, id, payload: engine.getPayload(id) }
  }

  it("the model's approval_consume path (engine.consume, no binding) is refused and the approval stays", async () => {
    const { engine, id, payload } = await held()
    expect(() => engine.consume(id, { sessionId: "sess_a" }, payload)).toThrowError(expect.objectContaining({ code: "approval_reserved" }))
    expect(engine.get(id)).toMatchObject({ status: "approved" })
  })

  it("the call gate's own consumption (no binding) is refused too", async () => {
    const { engine, id, payload } = await held()
    expect(() => engine.consume(id, { sessionId: "sess_a" }, payload, { target: B, subjects: [] })).toThrowError(expect.objectContaining({ code: "approval_reserved" }))
  })

  it("another call token is refused, the right one passes once", async () => {
    const { engine, id, payload } = await held()
    const other = mintCallToken({ appId: APP, toolId: "send", sessionId: "sess_a", sessionProved: true, reservedApprovalId: "apr_other" }).token
    expect(await consumeWithCallToken(other, id, payload, engine)).toMatchObject({ status: 403, body: { error: "approval_reserved" } })
    const mine = mintCallToken({ appId: APP, toolId: "send", sessionId: "sess_a", sessionProved: true, reservedApprovalId: id }).token
    expect((await consumeWithCallToken(mine, id, payload, engine)).status).toBe(200)
    expect((await consumeWithCallToken(mine, id, payload, engine)).status).toBe(409)
  })

  it("an identical request opened while it is held opens a new card; it does not hand back the held one", async () => {
    const { engine, gate, id } = await held()
    const { token } = mintCallToken({ appId: APP, toolId: "send_request", sessionId: "sess_a", sessionProved: true, gateCall: { site: "app", target: A, payload: {}, sessionId: "sess_a", declaredDefault: "always", mutates: true } })
    const again = await openWithCallToken(token, { kind: "send-draft", title: `Send ${n}`, payload: { draft: n }, target: B }, engine, gate)
    expect(again.status).toBe(201)
    const second = (again.body as { id: string }).id
    expect(second).not.toBe(id)
    expect(engine.get(second)?.status).toBe("pending")
    expect(engine.get(id)?.reservedFor).toBeDefined()
  })

  it("a held approval is found by neither lookup", async () => {
    const { engine, id } = await held()
    const record = engine.get(id)!
    const { findApprovalForCall, findReusable } = await import("../../request-intake/lookup.js")
    const demandeur = { sessionId: "sess_a" } as never
    expect(findApprovalForCall([record], { demandeur, target: B, payloadHash: record.payloadHash, subjects: [] })).toBeUndefined()
    expect(findReusable([record], { demandeur, target: B, payloadHash: record.payloadHash, subjects: [], class: "ordinary" })).toBeUndefined()
    const { reservedFor: _released, ...free } = record
    expect(findReusable([free], { demandeur, target: B, payloadHash: record.payloadHash, subjects: [], class: "ordinary" })).toBeDefined()
  })
})
