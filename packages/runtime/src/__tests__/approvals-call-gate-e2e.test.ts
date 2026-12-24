/**
 * End-to-end cases through the real gate, the real engine and the app-tool site:
 * a refused call, its exception, a delegate that answers, hesitates or runs out of power, a requester that
 * cannot answer itself, a content a human refused, a restart in the middle, two checks of one call, and a
 * delegate that tries to answer a prompt a rule reserved. Operators, targets and rules are made up.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { createSessionEventBus } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createCallGate, type CallGate } from "../approvals/call-gate/gate.js"
import { markRuledPermission, forgetRuledPermission } from "../approvals/call-gate/ruled-permissions.js"
import { registerPermissionsRespondTool } from "../approvals/answer-tools.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import { payloadSha256 } from "../approvals/canonical.js"
import { authorizeAppTool } from "../apps/tool-approval.js"
import { CallGateRefusal } from "../approvals/call-gate/refusal.js"
import type { RulesInput } from "../approvals/rules/types.js"

const EVIDENCE = { ipAddress: "127.0.0.1", userAgent: "test" }
const OWNER = { ...EVIDENCE, actorId: "owner" }
const SESSIONS: Record<string, { operator: string; operatorProved?: boolean }> = {
  sess_req: { operator: "operator:writer", operatorProved: true },
  sess_req2: { operator: "operator:writer", operatorProved: true },
  sess_ed: { operator: "operator:editor", operatorProved: true },
}
const APP = "crm"
const TARGET = "app:crm/merge"
const tool = { id: "merge", name: "Merge", version: "1.0.0", approval: "always", mutates: ["data:write"] } as never
const callPayload = (args: Record<string, unknown>) => ({ appId: APP, toolId: "merge", version: "1.0.0", approval: "always", inputHash: payloadSha256(args) })

let home: string
let rules: RulesInput
let grants: Map<string, number | undefined>
const engines: ApprovalsEngine[] = []

const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })

function boot(): { engine: ApprovalsEngine; gate: CallGate } {
  const engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: createSessionEventBus(),
    channels: [WEB_CLICK_CHANNEL],
    owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, actor) => actor === "owner" },
    operatorOfSession: id => SESSIONS[id]?.operator,
    resolveDelegation: operator => {
      const until = grants.get(operator)
      return grants.has(operator) && (until === undefined || until > Date.now()) ? { id: `g_${operator}`, ...(until !== undefined ? { until } : {}) } : undefined
    },
    delegationHolders: async () => [...grants].map(([operator, until]) => ({ operator, ...(until !== undefined ? { until } : {}) })),
  })
  engines.push(engine)
  const gate = createCallGate({
    loadRules: async () => ({ input: rules, sealMissing: false }),
    chainOf: id => ({ agent: id !== undefined && SESSIONS[id] ? { operator: SESSIONS[id]!.operator } : {}, launchers: [] }),
    attestedOperatorOf: id => SESSIONS[id]?.operator,
    findApprovalForCall: q => engine.findApprovalForCall(q),
    findRefusal: q => engine.findRefusal(q),
    consume: (id, sessionId, payload) => void engine.consume(id, sessionId ? { sessionId } : { operator: true }, payload),
  })
  return { engine, gate }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "call-gate-e2e-"))
  grants = new Map([["operator:editor", undefined]])
  rules = sealed({ agents: { writer: { rules: { [TARGET]: { decision: "deny", exception: ["operator://editor", "owner"] } } } } })
})
afterEach(() => {
  for (const e of engines.splice(0)) e.dispose()
  rmSync(home, { recursive: true, force: true })
})

const call = (s: { engine: ApprovalsEngine; gate: CallGate }, args: Record<string, unknown>, sessionId = "sess_req") =>
  authorizeAppTool(tool, APP, args, { callGate: s.gate, callerSessionId: sessionId, approvals: s.engine as never, log: () => {} })

/** The refusal of a call, then the exception it names, opened the way the agent would (the ready request). */
async function refusedThenAsk(s: { engine: ApprovalsEngine; gate: CallGate }, args: Record<string, unknown>, sessionId = "sess_req") {
  const err = await call(s, args, sessionId).then(() => undefined, e => e as CallGateRefusal)
  expect(err).toBeInstanceOf(CallGateRefusal)
  const refusal = err!.refusal.request!.input.exception.refusal
  const open = s.gate.exception(refusal, sessionId)
  return s.engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId }).record
}

describe("a refused call and its exception", () => {
  it("refusal, request, the delegate says yes, one call passes, the next is refused", async () => {
    const s = boot()
    const record = await refusedThenAsk(s, { pr: 1 })
    expect(record).toMatchObject({ reason: "exception", pendingResponder: "operator://editor", approver: "agent" })
    await s.engine.decideByDelegate(record.id, { operator: "operator:editor", sessionId: "sess_ed" }, "approve")
    await expect(call(s, { pr: 1 })).resolves.toBeUndefined()
    expect(s.engine.get(record.id)?.status).toBe("consumed")
    await expect(call(s, { pr: 1 })).rejects.toBeInstanceOf(CallGateRefusal)
  })

  it("a delegate in doubt passes the same request to the owner, who answers it", async () => {
    const s = boot()
    const record = await refusedThenAsk(s, { pr: 2 })
    const after = await s.engine.decideByDelegate(record.id, { operator: "operator:editor", sessionId: "sess_ed" }, "decline", "not sure")
    expect(after).toMatchObject({ id: record.id, status: "pending", pendingResponder: "owner" })
    await s.engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await expect(call(s, { pr: 2 })).resolves.toBeUndefined()
  })

  it("a delegate whose power ends during the wait leaves the same record to the owner", async () => {
    grants.set("operator:editor", Date.now() + 120)
    const s = boot()
    const record = await refusedThenAsk(s, { pr: 3 })
    await vi.waitFor(() => expect(s.engine.get(record.id)).toMatchObject({ status: "pending", pendingResponder: "owner" }), { timeout: 3000 })
    await s.engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await expect(call(s, { pr: 3 })).resolves.toBeUndefined()
  })

  it("the requester, and a session of the same identity, cannot answer for itself", async () => {
    grants.set("operator:writer", undefined)
    rules = sealed({ agents: { writer: { rules: { [TARGET]: { decision: "deny", exception: ["operator://writer", "operator://editor", "owner"] } } } } })
    const s = boot()
    const record = await refusedThenAsk(s, { pr: 4 })
    // The requester's own identity is skipped: the request is already with the editor.
    expect(record.pendingResponder).toBe("operator://editor")
    await expect(s.engine.decideByDelegate(record.id, { operator: "operator:writer", sessionId: "sess_req2" }, "approve")).rejects.toThrow()
    expect(s.engine.get(record.id)?.status).toBe("pending")
  })

  it("a restart in the middle keeps the request and its responders; a refusal kept in memory is gone and the call is simply made again", async () => {
    const first = boot()
    const record = await refusedThenAsk(first, { pr: 5 })
    const err = await call(first, { pr: 5 }).then(() => undefined, e => e as CallGateRefusal)
    const oldId = err!.refusal.request!.input.exception.refusal
    first.engine.dispose()
    const second = boot()
    expect(second.engine.get(record.id)).toMatchObject({ status: "pending", pendingResponder: "operator://editor" })
    expect(() => second.gate.exception(oldId, "sess_req")).toThrow(/make the call again/)
    // The call, made again, is refused again with a new refusal, and asking for it finds the request that survived.
    const again = await call(second, { pr: 5 }).then(() => undefined, e => e as CallGateRefusal)
    const open = second.gate.exception(again!.refusal.request!.input.exception.refusal, "sess_req")
    const reopened = second.engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId: "sess_req" })
    expect(reopened).toMatchObject({ reused: true, record: { id: record.id } })
  })
})

describe("a content a human refused", () => {
  it("a no blocks the same content on a controlled call, under an allow, under a mandate and after a restart", async () => {
    rules = sealed({ defaults: { rules: { [TARGET]: "allow" } } })
    const first = boot()
    // The agent asked on its own for this very content; the owner said no.
    const voluntary = first.engine.request(
      { kind: "send", target: TARGET, title: "merge", preview: {}, payload: callPayload({ pr: 6 }), facts: { voluntary: true }, intake: { operationId: "op_v", reuse: true, enforceRefusal: true } },
      { sessionId: "sess_req" },
    )
    await first.engine.decideByChannel(voluntary.id, "deny", WEB_CLICK_CHANNEL, OWNER)
    await expect(call(first, { pr: 6 })).rejects.toMatchObject({ refusal: { code: "refused_content" } })
    // Another session of the same agent (the mandate): the same refusal binds.
    await expect(call(first, { pr: 6 }, "sess_req2")).rejects.toMatchObject({ refusal: { code: "refused_content" } })
    // Other content is not concerned.
    await expect(call(first, { pr: 7 })).resolves.toBeUndefined()
    first.engine.dispose()
    const second = boot()
    await expect(call(second, { pr: 6 })).rejects.toMatchObject({ refusal: { code: "refused_content" } })
  })

  it("the owner reopening a refusal lifts it for that content only: the rule still applies at the next call", async () => {
    rules = sealed({ defaults: { rules: { [TARGET]: "allow" } } })
    const s = boot()
    const v = s.engine.request(
      { kind: "send", target: TARGET, title: "merge", preview: {}, payload: callPayload({ pr: 20 }), facts: { voluntary: true }, intake: { operationId: "op_r1", reuse: true, enforceRefusal: true } },
      { sessionId: "sess_req" },
    )
    await s.engine.decideByChannel(v.id, "deny", WEB_CLICK_CHANNEL, OWNER)
    await expect(call(s, { pr: 20 })).rejects.toMatchObject({ refusal: { code: "refused_content" } })
    await s.engine.reopen(v.id, WEB_CLICK_CHANNEL, OWNER)
    await expect(call(s, { pr: 20 })).resolves.toBeUndefined()
    // The same content under a rule that denies it: reopening lifted the refusal of a human, not the rule.
    rules = sealed({ defaults: { rules: { [TARGET]: "deny" } } })
    await expect(call(s, { pr: 20 })).rejects.toMatchObject({ refusal: { code: "rule_denied" } })
  })

  it("a voluntary request the owner accepted is found by the call that follows: no second card", async () => {
    rules = sealed({ defaults: { rules: { [TARGET]: { decision: "ask", approver: ["owner"] } } } })
    const s = boot()
    const voluntary = s.engine.request(
      { kind: "send", target: TARGET, title: "merge", preview: {}, payload: callPayload({ pr: 8 }), facts: { voluntary: true }, intake: { operationId: "op_v2", reuse: true, enforceRefusal: true } },
      { sessionId: "sess_req" },
    )
    await s.engine.decideByChannel(voluntary.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await expect(call(s, { pr: 8 })).resolves.toBeUndefined()
    expect(s.engine.list({ status: "pending" })).toHaveLength(0)
    expect(s.engine.get(voluntary.id)?.status).toBe("consumed")
  })

  it("an approval obtained under the root of a lineage is used by that same identity, not the operator's", async () => {
    rules = sealed({ defaults: { rules: { [TARGET]: { decision: "ask", approver: ["owner"] } } } })
    const s = boot()
    const done = authorizeAppTool(tool, APP, { pr: 9 }, { callGate: s.gate, approvals: s.engine as never, origin: { rootSessionId: "sess_req" } as never, log: () => {} })
    await vi.waitFor(() => expect(s.engine.list({ status: "pending" })).toHaveLength(1))
    expect(s.engine.list({ status: "pending" })[0]).toMatchObject({ requestedBy: { sessionId: "sess_req" } })
    await s.engine.decideByChannel(s.engine.list({ status: "pending" })[0]!.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await expect(done).resolves.toBeUndefined()
    // An approval found for the root, with no engine to use it: refused, never let through.
    rules = sealed({ defaults: { rules: { [TARGET]: { decision: "ask", approver: ["owner"] } } } })
    const v = s.engine.request({ kind: "send", target: TARGET, title: "m", preview: {}, payload: callPayload({ pr: 10 }), facts: { voluntary: true }, intake: { operationId: "op_v3", reuse: true, enforceRefusal: true } }, { sessionId: "sess_req" })
    await s.engine.decideByChannel(v.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await expect(authorizeAppTool(tool, APP, { pr: 10 }, { callGate: s.gate, callerSessionId: "sess_req", log: () => {} })).rejects.toThrow(/approval engine/)
  })
})

describe("two checks of one call", () => {
  it("one card and one effect: the second check lands on the request of the first, and only one consumes it", async () => {
    rules = sealed({ defaults: { rules: { [TARGET]: { decision: "ask", approver: ["owner"] } } } })
    const s = boot()
    const a = call(s, { pr: 11 }).then(() => "ran", () => "refused")
    const b = call(s, { pr: 11 }).then(() => "ran", () => "refused")
    await vi.waitFor(() => expect(s.engine.list({ status: "pending" }).length).toBeGreaterThan(0))
    expect(s.engine.list({ status: "pending" })).toHaveLength(1)
    await s.engine.decideByChannel(s.engine.list({ status: "pending" })[0]!.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    expect((await Promise.all([a, b])).sort()).toEqual(["ran", "refused"])
  })
})

describe("a delegate answering a prompt a rule reserved", () => {
  type Row = { operator?: string; operatorProved?: boolean; parentSessionId?: string; kind?: string }
  const ROWS: Record<string, Row> = {
    sess_boss: { operator: "operator:lead", operatorProved: true },
    sess_child: { operator: "operator:worker", operatorProved: true, parentSessionId: "sess_boss" },
    sess_grand: { operator: "operator:grand", operatorProved: true },
  }
  async function respond(
    args: Record<string, unknown>,
    o: { owner?: string; rows?: Record<string, Row>; child?: string; grant?: { until?: number } | undefined | "none"; resolve?: boolean } = {},
  ) {
    const rows = o.rows ?? ROWS
    const respondPermission = vi.fn(async () => ({ ok: true as const, permission: { id: "tc9", sessionId: "sess_child" }, decision: (args.decision as "approve" | "deny") ?? "approve" }))
    const registry = {
      listPendingPermissions: () => [{ id: "tc9", sessionId: "sess_child" }],
      respondPermission,
      get: (id: string) => rows[id],
    }
    const grant = o.grant === "none" ? undefined : (o.grant ?? {})
    const server = new McpServer({ name: "t", version: "1" })
    registerPermissionsRespondTool(server, {
      registry: registry as never,
      isSessionInScope: () => true,
      callerScope: { ownerSessionId: o.owner ?? "sess_boss" },
      ...(o.resolve === false ? {} : { delegatedAnswers: { resolveDelegation: async () => grant } }),
    } as never)
    const client = new Client({ name: "c", version: "1" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    const out = await client.callTool({ name: "permissions_respond", arguments: { id: "tc9", ...args } })
    return { out: JSON.parse((out.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>, respondPermission }
  }
  const ruledBy = (who: string) => markRuledPermission("tc9", { state: "ruled", responders: [{ who }] as never, target: "harness:claude/Bash", rule: "defaults:harness:claude/Bash" })
  afterEach(() => forgetRuledPermission("tc9"))

  it("a rule that asks the owner is not answered by an orchestrator; a no stays allowed", async () => {
    ruledBy("owner")
    const yes = await respond({ decision: "approve" })
    expect(yes.out).toMatchObject({ error: "not_a_responder", rule: "defaults:harness:claude/Bash" })
    expect(yes.respondPermission).not.toHaveBeenCalled()
    expect((await respond({ decision: "deny" })).out).toMatchObject({ ok: true })
  })

  it("a rule that names the delegate lets a delegate with a valid delegation through", async () => {
    ruledBy("delegate")
    expect((await respond({ decision: "approve" })).out).toMatchObject({ ok: true })
  })

  it("an answering session with no attested operator is refused", async () => {
    ruledBy("delegate")
    expect((await respond({ decision: "approve" }, { rows: { ...ROWS, sess_boss: {} } })).out).toMatchObject({ error: "not_a_responder" })
  })

  it("the requester's own operator cannot answer for itself", async () => {
    ruledBy("delegate")
    expect((await respond({ decision: "approve" }, { rows: { ...ROWS, sess_child: { operator: "operator:lead", operatorProved: true, parentSessionId: "sess_boss" } } })).out).toMatchObject({ error: "not_a_responder" })
  })

  it("operator://x is answered only by that operator", async () => {
    ruledBy("operator://lead")
    expect((await respond({ decision: "approve" })).out).toMatchObject({ ok: true })
    ruledBy("operator://someone-else")
    expect((await respond({ decision: "approve" })).out).toMatchObject({ error: "not_a_responder" })
  })

  it("supervisor is the operator of the direct parent, not of a grandparent", async () => {
    ruledBy("supervisor")
    expect((await respond({ decision: "approve" })).out).toMatchObject({ ok: true })
    ruledBy("supervisor")
    const grandparent = { ...ROWS, sess_child: { operator: "operator:worker", operatorProved: true, parentSessionId: "sess_mid" }, sess_mid: { operator: "operator:mid", operatorProved: true, parentSessionId: "sess_boss" } }
    expect((await respond({ decision: "approve" }, { rows: grandparent })).out).toMatchObject({ error: "not_a_responder" })
  })

  it("supervisor reads the parent's PROVED operator: a parent that predates the proof, or was not proved, lets no delegate answer; a proved one does", async () => {
    const rows = (parent: Row) => ({
      sess_boss: { operator: "operator:lead", operatorProved: true },
      sess_mid: parent,
      sess_child: { operator: "operator:worker", operatorProved: true, parentSessionId: "sess_mid" },
    })
    for (const parent of [{ operator: "operator:lead" }, { operator: "operator:lead", operatorProved: false }]) {
      ruledBy("supervisor")
      expect((await respond({ decision: "approve" }, { rows: rows(parent) })).out).toMatchObject({ error: "not_a_responder" })
    }
    ruledBy("supervisor")
    expect((await respond({ decision: "approve" }, { rows: rows({ operator: "operator:lead", operatorProved: true }) })).out).toMatchObject({ ok: true })
  })

  it("a delegation that is absent or expired at answer time refuses; without a resolver too", async () => {
    ruledBy("delegate")
    expect((await respond({ decision: "approve" }, { grant: "none" })).out).toMatchObject({ error: "not_a_responder" })
    expect((await respond({ decision: "approve" }, { grant: { until: Date.now() - 1000 } })).out).toMatchObject({ error: "not_a_responder" })
    expect((await respond({ decision: "approve" }, { resolve: false })).out).toMatchObject({ error: "not_a_responder" })
  })

  it("while the rules are being read the answer is retry; after a failed read only the owner can approve", async () => {
    markRuledPermission("tc9", { state: "checking" })
    expect((await respond({ decision: "approve" })).out).toMatchObject({ error: "retry" })
    markRuledPermission("tc9", { state: "unknown" })
    expect((await respond({ decision: "approve" })).out).toMatchObject({ error: "not_a_responder" })
    expect((await respond({ decision: "deny" })).out).toMatchObject({ ok: true })
  })

  it("without a rule asking, nothing changes: the orchestrator answers inside its delegation as before", async () => {
    forgetRuledPermission("tc9")
    expect((await respond({ decision: "approve" }, { resolve: false })).out).toMatchObject({ ok: true })
  })
})
