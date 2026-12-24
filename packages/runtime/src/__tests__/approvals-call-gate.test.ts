/**
 * The call gate: one resolution for every site. Without an `approvals.rules` block it resolves nothing; with one it
 * lets a call through, asks, or refuses it with a stable refusal and a ready request for an exception.
 */

import { execFileSync } from "node:child_process"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { z } from "zod"

import { createSessionEventBus } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { registerApprovalTools } from "../approvals/tools.js"
import { createCallGate, type CallGate, type CallGateDeps, type LoadedRules } from "../approvals/call-gate/gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { readConfigStrict } from "../approvals/call-gate/daemon.js"
import { journalHasRuleChange } from "../approvals/call-gate/journal.js"
import { isAnswerTool } from "../approvals/call-gate/exempt.js"
import { gateHarnessPrompt } from "../approvals/call-gate/harness.js"
import { expectHookGate, settleHookGate } from "../approvals/call-gate/hook-gate.js"
import { delegateMayApprove, forgetRuledPermission, markRuledPermission, ruledPermissionOf } from "../approvals/call-gate/ruled-permissions.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import { withToolDenyGate } from "../tools/tool-deny-gate.js"
import { authorizeAppTool } from "../apps/tool-approval.js"
import type { GateCall } from "../approvals/call-gate/types.js"
import type { RulesInput } from "../approvals/rules/types.js"

const EVIDENCE = { ipAddress: "127.0.0.1", userAgent: "test" }
const OWNER = { ...EVIDENCE, actorId: "owner" }
const SEND = "app:crm/send_mail"
const OPERATORS: Record<string, string> = { sess_a: "operator:drafter", sess_b: "operator:mailer" }

let home: string
let engine: ApprovalsEngine
let rules: RulesInput | "unreadable" | undefined
let sealMissing = false

const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const none: RulesInput = { sealed: { state: "absent" }, unsealed: { state: "absent" } }

function gateWith(extra: Partial<CallGateDeps> = {}): CallGate {
  return createCallGate({
    loadRules: async (): Promise<LoadedRules | "unreadable"> => (rules === "unreadable" ? "unreadable" : { input: rules ?? none, sealMissing }),
    chainOf: id => ({ agent: id !== undefined && OPERATORS[id] !== undefined ? { operator: OPERATORS[id] } : {}, launchers: [] }),
    attestedOperatorOf: id => OPERATORS[id],
    findApprovalForCall: q => engine.findApprovalForCall(q),
    consume: (id, sessionId, payload) => void engine.consume(id, sessionId ? { sessionId } : { operator: true }, payload),
    ...extra,
  })
}

const call = (extra: Partial<GateCall> = {}): GateCall => ({ site: "app", target: SEND, payload: { n: 1 }, sessionId: "sess_a", ...extra })

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "call-gate-"))
  rules = undefined
  sealMissing = false
  engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: createSessionEventBus(),
    channels: [WEB_CLICK_CHANNEL],
    owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, actor) => actor === "owner" },
    operatorOfSession: id => OPERATORS[id],
  })
})
afterEach(() => {
  installCallGate(undefined)
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
})

describe("without an approvals.rules block", () => {
  it("resolves nothing: the site keeps the path it follows today", async () => {
    const g = await gateWith().check(call())
    expect(g.kind).toBe("path")
  })

  it("a deny of hooks.json refuses, names the rule and gives a ready request for an exception", async () => {
    const gate = gateWith()
    const g = await gate.check(call({ hookDeny: { rule: "no-mail" } }))
    expect(g).toMatchObject({ kind: "refuse", refusal: { code: "hook_denied", rule: "hooks.json:no-mail", final: false, exception: ["owner"] } })
    if (g.kind !== "refuse") return
    expect(g.refusal.request?.tool).toBe("approval_request")
    expect(g.refusal.message).toContain("hooks.json:no-mail")
  })

  it("an unreadable configuration asks the owner instead of reading it as no rules; a final refusal still refuses", async () => {
    rules = "unreadable"
    const asked = await gateWith().check(call())
    expect(asked).toMatchObject({ kind: "ask", open: { facts: { responders: [{ who: "owner" }] } }, reports: [{ code: "config_unreadable" }] })
    const refused = await gateWith().check(call({ explicitDenial: { source: "action-gate" } }))
    expect(refused).toMatchObject({ kind: "refuse", refusal: { code: "explicit_denial", final: true, exception: "none" } })
  })

  it("a vanished seal while the journal records sealed rules asks the owner", async () => {
    sealMissing = true
    const g = await gateWith().check(call())
    expect(g).toMatchObject({ kind: "ask", reports: [{ code: "seal_missing" }] })
  })
})

describe("with sealed rules", () => {
  const DENY = { agents: { drafter: { rules: { [SEND]: { decision: "deny", exception: ["owner"] } } }, mailer: { rules: { [SEND]: "allow" } } } }

  it("a rule allows one agent and refuses another: the rule of X has no effect on Y; the pass names the rule", async () => {
    rules = sealed(DENY)
    const gate = gateWith()
    expect(await gate.check(call({ sessionId: "sess_b" }))).toMatchObject({ kind: "pass", ruleIds: ["mailer:app:crm/send_mail"] })
    expect(await gate.check(call({ sessionId: "sess_a" }))).toMatchObject({ kind: "refuse", refusal: { code: "rule_denied", rule: "drafter:app:crm/send_mail" } })
  })

  it("an agent the daemon cannot name is never the owner: the strictest answer over all layers, no exception offered", async () => {
    rules = sealed(DENY)
    const g = await gateWith().check(call({ sessionId: undefined }))
    expect(g).toMatchObject({ kind: "refuse", refusal: { code: "rule_denied", exception: "none" } })
    if (g.kind === "refuse") expect(g.refusal.request).toBeUndefined()
  })

  it("an exception: refusal, request, the owner says yes, one call passes, the next is refused", async () => {
    rules = sealed(DENY)
    const gate = gateWith()
    const first = await gate.check(call())
    if (first.kind !== "refuse") throw new Error("expected a refusal")
    const id = first.refusal.request!.input.exception.refusal
    const open = gate.exception(id, "sess_a")
    const { record } = engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId: "sess_a" })
    expect(record).toMatchObject({ reason: "exception", target: SEND, pendingResponder: "owner" })
    // Asking again for the same refusal finds the same request.
    expect(engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId: "sess_a" }).reused).toBe(true)
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)

    const second = await gate.check(call())
    expect(second).toMatchObject({ kind: "approved", id: record.id })
    if (second.kind === "approved") gate.consume(second.id, "sess_a", call().payload)
    expect((await gate.check(call())).kind).toBe("refuse")
  })

  it("another session cannot use a refusal it was not given; a rule that admits none gives no request", async () => {
    rules = sealed(DENY)
    const gate = gateWith()
    const g = await gate.check(call())
    if (g.kind !== "refuse") throw new Error("expected a refusal")
    const id = g.refusal.request!.input.exception.refusal
    expect(() => gate.exception(id, "sess_b")).toThrow(/no such refusal/)
    expect(() => gate.exception("ref_missing", "sess_a")).toThrow(/no such refusal/)
    rules = sealed({ agents: { drafter: { rules: { [SEND]: { decision: "deny", exception: "none" } } } } })
    const closed = await gate.check(call())
    expect(closed).toMatchObject({ kind: "refuse", refusal: { exception: "none" } })
    if (closed.kind === "refuse") expect(closed.refusal.request).toBeUndefined()
  })

  it("a refusal the host already holds is final and no rule changes it", async () => {
    rules = sealed({ defaults: { rules: { [SEND]: "allow" } } })
    const g = await gateWith().check(call({ explicitDenial: { source: "aip38", detail: "denied" } }))
    expect(g).toMatchObject({ kind: "refuse", refusal: { code: "explicit_denial", final: true, exception: "none" } })
    expect(await gateWith().check(call({ target: "zzz:x/y" }))).toMatchObject({ kind: "refuse", refusal: { code: "unknown_space" } })
  })

  it("an ask opens one request for the call: a second check of the same operation lands on it; a voluntary approval is found first", async () => {
    rules = sealed({ defaults: { rules: { [SEND]: { decision: "ask", approver: ["owner"] } } } })
    const gate = gateWith()
    const a = await gate.check(call())
    if (a.kind !== "ask") throw new Error("expected an ask")
    const input = { kind: "app-tool:crm/send_mail", target: SEND, title: "t", preview: {}, payload: call().payload, facts: { attested: true as const, ...a.open.facts }, intake: a.open.intake }
    const r1 = engine.openRequest(input, { sessionId: "sess_a" })
    const r2 = engine.openRequest(input, { sessionId: "sess_a" })
    expect(r2.reused).toBe(true)
    expect(r2.record.id).toBe(r1.record.id)
    expect(r1.record).toMatchObject({ pendingResponder: "owner", policyRuleIds: ["defaults:app:crm/send_mail"] })
    await engine.decideByChannel(r1.record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    expect(await gate.check(call())).toMatchObject({ kind: "approved", id: r1.record.id })
  })

  it("an allow that rests on a rule nobody sealed is not an allow", async () => {
    rules = { sealed: { state: "absent" }, unsealed: parseRulesBlock({ defaults: { rules: { [SEND]: "allow" } } }) }
    expect((await gateWith().check(call())).kind).toBe("path")
    rules = { sealed: parseRulesBlock({ defaults: { rules: { [SEND]: "allow" } } }), unsealed: parseRulesBlock({ defaults: { rules: { [SEND]: "ask" } } }) }
    expect((await gateWith().check(call())).kind).toBe("ask")
  })

  it("a created tool is only hardened: allow and ask change nothing, deny refuses", async () => {
    const target = "agentproto/created_tool_call"
    for (const decision of ["allow", "ask"]) {
      rules = sealed({ defaults: { rules: { [target]: decision } } })
      expect((await gateWith().check(call({ target, hardenOnly: true }))).kind).toBe("path")
    }
    rules = sealed({ defaults: { rules: { [target]: "deny" } } })
    expect((await gateWith().check(call({ target, hardenOnly: true }))).kind).toBe("refuse")
  })

  it("a daemon tool declared `auto` is not blocked by `*: ask`, and a rule that names it applies", async () => {
    const target = "agentproto/config_get"
    rules = sealed({ defaults: { "*": "ask" } })
    expect((await gateWith().check(call({ site: "daemon", target, declaredDefault: "auto" }))).kind).toBe("pass")
    rules = sealed({ defaults: { "*": "ask", rules: { [target]: "deny" } } })
    expect((await gateWith().check(call({ site: "daemon", target, declaredDefault: "auto" }))).kind).toBe("refuse")
  })
})

describe("the exception through approval_request", () => {
  it("opens the request the refusal named; nothing else the caller sends decides what it holds", async () => {
    rules = sealed({ agents: { drafter: { rules: { [SEND]: { decision: "deny", exception: ["owner"] } } } } })
    const gate = gateWith()
    installCallGate(gate)
    const g = await gate.check(call())
    if (g.kind !== "refuse") throw new Error("expected a refusal")
    const server = new McpServer({ name: "t", version: "1" })
    registerApprovalTools(server, { engine, callerSessionId: "sess_a" })
    const client = new Client({ name: "c", version: "1" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    const out = await client.callTool({ name: "approval_request", arguments: g.refusal.request!.input })
    const body = JSON.parse((out.content as Array<{ text: string }>)[0]!.text) as { id: string; status: string; reason?: string }
    expect(body).toMatchObject({ status: "pending" })
    expect(engine.get(body.id)).toMatchObject({ reason: "exception", target: SEND, policyRuleId: "drafter:app:crm/send_mail" })
    const again = JSON.parse(((await client.callTool({ name: "approval_request", arguments: g.refusal.request!.input })).content as Array<{ text: string }>)[0]!.text) as { id: string; reused?: boolean }
    expect(again).toMatchObject({ id: body.id, reused: true })
  })
})

describe("daemon tools", () => {
  async function connect(gate: CallGate, name: string, denyEverything = false) {
    installCallGate(gate)
    const raw = new McpServer({ name: "t", version: "1" })
    const wrapped = withToolDenyGate(raw, [], "sess_a")
    const ran = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }))
    wrapped.tool(name, "x", { v: z.string().optional() }, ran)
    void denyEverything
    const client = new Client({ name: "c", version: "1" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([raw.connect(a), client.connect(b)])
    return { client, ran }
  }

  it("a rule that names a daemon tool refuses it with the stable refusal; `*: ask` does not block it", async () => {
    rules = sealed({ defaults: { "*": "ask", rules: { "agentproto/config_set": "deny" } } })
    const gate = gateWith()
    const set = await connect(gate, "config_set")
    const out = await set.client.callTool({ name: "config_set", arguments: {} })
    expect(out.isError).toBe(true)
    expect(JSON.parse((out.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ error: "rule_denied", target: "agentproto/config_set" })
    expect(set.ran).not.toHaveBeenCalled()
    const get = await connect(gate, "config_get")
    await get.client.callTool({ name: "config_get", arguments: {} })
    expect(get.ran).toHaveBeenCalledTimes(1)
  })

  it("the tools that ask for, wait on and answer approvals are never held by a rule", async () => {
    rules = sealed({ defaults: { rules: { "agentproto/approval_get": "deny", "agentproto/permissions_respond": "deny" } } })
    const gate = gateWith()
    for (const name of ["approval_get", "permissions_respond"]) {
      const t = await connect(gate, name)
      await t.client.callTool({ name, arguments: {} })
      expect(t.ran).toHaveBeenCalledTimes(1)
    }
    expect(["approval_request", "approval_wait", "approval_decide_delegated", "permissions_respond", "workflow_escalation_resolve"].every(isAnswerTool)).toBe(true)
    expect(isAnswerTool("config_set")).toBe(false)
  })
})

describe("the harness's own permission", () => {
  const io = (parked: boolean) => {
    const state = { parked, answers: [] as Array<[string, string | undefined]> }
    return { state, io: { parked: () => state.parked, park: () => { state.parked = true }, answer: (d: "approve" | "deny", f?: string) => { state.answers.push([d, f]) }, say: () => {} } }
  }
  const prompt = (over: Record<string, unknown> = {}) => ({ sessionId: "sess_a", harness: "claude", nameProved: true, toolName: "Bash", toolCallId: "tc1", options: [{ optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }], command: "git push", rawInput: { command: "git push" } as unknown, held: true, hookDeny: undefined as string | undefined, ...over })

  it("a deny of hooks.json refuses the prompt, with or without a gate", async () => {
    const a = io(true)
    await gateHarnessPrompt(undefined, prompt({ hookDeny: "no-push" }), a.io)
    expect(a.state.answers[0]?.[0]).toBe("deny")
    expect(a.state.answers[0]?.[1]).toContain("hooks.json:no-push")
    const b = io(true)
    await gateHarnessPrompt(gateWith(), prompt({ hookDeny: "no-push" }), b.io)
    expect(b.state.answers[0]?.[0]).toBe("deny")
  })

  it("a rule allows a parked prompt and refuses another; an ask keeps the wait; a daemon-served tool is looked at like the others", async () => {
    rules = sealed({ defaults: { rules: { "harness:claude/Read": "allow", "harness:claude/Bash(git push *)": "deny" } } })
    const gate = gateWith()
    const read = io(true)
    await gateHarnessPrompt(gate, prompt({ toolName: "Read", command: undefined }), read.io)
    expect(read.state.answers.map(a => a[0])).toEqual(["approve"])
    const push = io(true)
    await gateHarnessPrompt(gate, prompt({ command: "git push origin main" }), push.io)
    expect(push.state.answers.map(a => a[0])).toEqual(["deny"])
    const other = io(true)
    await gateHarnessPrompt(gate, prompt({ toolName: "Write", command: undefined }), other.io)
    expect(other.state.answers).toEqual([])
    rules = sealed({ defaults: { rules: { "*": "deny" } } })
    const served = io(true)
    await gateHarnessPrompt(gateWith(), prompt({ toolName: "mcp__agentproto__config_get", command: undefined }), served.io)
    expect(served.state.answers.map(a => a[0])).toEqual(["deny"])
  })
})

describe("the harness prompt, the hard cases", () => {
  const io = (parked: boolean) => {
    const state = { parked, answers: [] as Array<[string, string | undefined]>, said: [] as string[] }
    return { state, io: { parked: () => state.parked, park: () => { state.parked = true }, answer: (d: "approve" | "deny", f?: string) => { state.answers.push([d, f]) }, say: (l: string) => { state.said.push(l) } } }
  }
  const prompt = (over: Record<string, unknown> = {}) => ({ sessionId: "sess_a", harness: "claude", nameProved: true, toolName: "Write", toolCallId: "tc1", options: [{ optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }], command: undefined, rawInput: { path: "a.txt", content: "A" } as unknown, held: true, hookDeny: undefined as string | undefined, ...over })
  const WRITE_DENY = { defaults: { rules: { "harness:claude/Write": { decision: "deny", exception: ["owner"] } } } }

  it("an exception for one content does not admit another: the exact input is bound by its digest", async () => {
    rules = sealed(WRITE_DENY)
    const gate = gateWith()
    const first = io(true)
    await gateHarnessPrompt(gate, prompt(), first.io)
    expect(first.state.answers.map(a => a[0])).toEqual(["deny"])
    const id = /"refusal":"(ref_[a-f0-9]+)"/.exec(first.state.answers[0]![1]!)![1]!
    const open = gate.exception(id, "sess_a")
    const { record } = engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId: "sess_a" })
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    expect(JSON.stringify(record)).not.toContain("content")
    const other = io(true)
    await gateHarnessPrompt(gate, prompt({ rawInput: { path: "a.txt", content: "B" } }), other.io)
    expect(other.state.answers.map(a => a[0])).toEqual(["deny"])
    const same = io(true)
    await gateHarnessPrompt(gate, prompt(), same.io)
    expect(same.state.answers.map(a => a[0])).toEqual(["approve"])
  })

  it("an exception is used only for a prompt that offers the plain `allow once`: an `always` option alone leaves it usable", async () => {
    rules = sealed(WRITE_DENY)
    const gate = gateWith()
    const first = io(true)
    await gateHarnessPrompt(gate, prompt(), first.io)
    const id = /"refusal":"(ref_[a-f0-9]+)"/.exec(first.state.answers[0]![1]!)![1]!
    const open = gate.exception(id, "sess_a")
    const { record } = engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId: "sess_a" })
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    const always = io(true)
    await gateHarnessPrompt(gate, prompt({ toolCallId: "tc_always", options: [{ optionId: "always", kind: "allow_always" }] }), always.io)
    expect(always.state.answers).toEqual([])
    expect(always.state.said.join("\n")).toContain("exception was not used")
    expect(engine.get(record.id)?.status).not.toBe("consumed")
    forgetRuledPermission("tc_always")
    const once = io(true)
    await gateHarnessPrompt(gate, prompt({ toolCallId: "tc_once" }), once.io)
    expect(once.state.answers.map(a => a[0])).toEqual(["approve"])
    expect(engine.get(record.id)?.status).toBe("consumed")
  })

  it("a rule `allow` with no plain `allow once` leaves the prompt held and says why", async () => {
    rules = sealed({ defaults: { rules: { "harness:claude/Write": "allow" } } })
    const held = io(true)
    await gateHarnessPrompt(gateWith(), prompt({ options: [{ optionId: "always", kind: "allow_always" }] }), held.io)
    expect(held.state.answers).toEqual([])
    expect(held.state.said.join("\n")).toContain("no plain \"allow once\" option")
  })

  it("a session that does not hold its requests is told the rule could not apply: nothing is parked, nothing is called refused", async () => {
    rules = sealed(WRITE_DENY)
    const x = io(false)
    await gateHarnessPrompt(gateWith(), prompt({ held: false }), x.io)
    expect(x.state.answers).toEqual([])
    expect(x.state.parked).toBe(false)
    expect(x.state.said.join("\n")).toContain("could not apply")
    expect(x.state.said.join("\n")).not.toContain("refused")
    const y = io(false)
    await gateHarnessPrompt(undefined, prompt({ held: false, hookDeny: "no-write" }), y.io)
    expect(y.state.answers).toEqual([])
    expect(y.state.said.join("\n")).toContain("could not apply")
  })

  it("a session that does not hold its requests: silence without a block, one line per rule with one", async () => {
    rules = undefined
    const quiet = io(false)
    await gateHarnessPrompt(gateWith(), prompt({ held: false, sessionId: "sess_quiet" }), quiet.io)
    expect(quiet.state.said).toEqual([])
    rules = sealed(WRITE_DENY)
    const gate = gateWith()
    const one = io(false)
    await gateHarnessPrompt(gate, prompt({ held: false, sessionId: "sess_once" }), one.io)
    await gateHarnessPrompt(gate, prompt({ held: false, sessionId: "sess_once", toolCallId: "tc2" }), one.io)
    expect(one.state.said).toHaveLength(1)
    expect(engine.list({ status: "pending" })).toHaveLength(0)
  })

  it("a held prompt is marked as being checked before the first await; a failed check leaves only the owner; no block clears the mark", async () => {
    rules = sealed({ defaults: { rules: { "harness:claude/Write": { decision: "ask", approver: ["delegate"] } } } })
    const gate = gateWith()
    const pending = gateHarnessPrompt(gate, prompt({ toolCallId: "tcR" }), io(true).io)
    expect(ruledPermissionOf("tcR")).toEqual({ state: "checking" })
    await pending
    expect(ruledPermissionOf("tcR")?.state).toBe("ruled")
    forgetRuledPermission("tcR")
    const boom = { ...gate, check: async () => { throw new Error("nope") } } as CallGate
    await gateHarnessPrompt(boom, prompt({ toolCallId: "tcE" }), io(true).io)
    expect(ruledPermissionOf("tcE")).toEqual({ state: "unknown" })
    forgetRuledPermission("tcE")
    rules = undefined
    await gateHarnessPrompt(gateWith(), prompt({ toolCallId: "tcN" }), io(true).io)
    expect(ruledPermissionOf("tcN")).toBeUndefined()
  })

  it("a permission settled by another route leaves the table", async () => {
    const { createSessionEventBus } = await import("../sessions/event-bus.js")
    const { installDaemonCallGate } = await import("../approvals/call-gate/daemon.js")
    const bus = createSessionEventBus()
    installDaemonCallGate({ registry: { get: () => undefined } as never, events: bus, findApprovalForCall: () => undefined, stateDir: home })
    markRuledPermission("tcX", { state: "checking" })
    bus.emit({ type: "session:permission-resolved", sessionId: "s", permissionId: "tcX", decision: "cancelled", ts: new Date().toISOString() } as never)
    expect(ruledPermissionOf("tcX")).toBeUndefined()
  })

  it("a prompt no written rule names keeps today's path: nothing reserved, nothing said; a written `*` does reserve it", async () => {
    rules = sealed({ defaults: { rules: { "app:other/thing": "deny" } } })
    const gate = gateWith()
    const held = io(true)
    await gateHarnessPrompt(gate, prompt({ toolCallId: "tcU" }), held.io)
    expect(held.state.answers).toEqual([])
    expect(ruledPermissionOf("tcU")).toBeUndefined()
    const free = io(false)
    await gateHarnessPrompt(gate, prompt({ held: false, sessionId: "sess_a" }), free.io)
    expect(free.state.said).toEqual([])
    rules = sealed({ defaults: { "*": "ask", rules: { "app:other/thing": "deny" } } })
    const star = io(true)
    await gateHarnessPrompt(gateWith(), prompt({ toolCallId: "tcS" }), star.io)
    expect(ruledPermissionOf("tcS")?.state).toBe("ruled")
    forgetRuledPermission("tcS")
  })

  it("an error never approves: the held prompt stays held and the error is said", async () => {
    const boom = { ...gateWith(), check: async () => { throw new Error("rules unreadable") } } as CallGate
    const x = io(true)
    await gateHarnessPrompt(boom, prompt(), x.io)
    expect(x.state.answers).toEqual([])
    expect(x.state.said.join("\n")).toContain("rules unreadable")
    const missing = gateWith({ consume: undefined })
    rules = sealed(WRITE_DENY)
    const first = io(true)
    await gateHarnessPrompt(missing, prompt(), first.io)
    const open = missing.exception(/"refusal":"(ref_[a-f0-9]+)"/.exec(first.state.answers[0]![1]!)![1]!, "sess_a")
    const { record } = engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId: "sess_a" })
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    const again = io(true)
    await gateHarnessPrompt(missing, prompt(), again.io)
    expect(again.state.answers).toEqual([])
    expect(again.state.said.join("\n")).toContain("could not be used")
  })

  it("a daemon-served tool, a deny of hooks.json and an exception: the exception is used and the prompt approved", async () => {
    rules = undefined
    const gate = gateWith()
    const p = prompt({ toolName: "mcp__agentproto__config_set", rawInput: { key: "a" }, hookDeny: "no-config" })
    const first = io(true)
    await gateHarnessPrompt(gate, p, first.io)
    expect(first.state.answers.map(a => a[0])).toEqual(["deny"])
    const open = gate.exception(/"refusal":"(ref_[a-f0-9]+)"/.exec(first.state.answers[0]![1]!)![1]!, "sess_a")
    const { record } = engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId: "sess_a" })
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    const again = io(true)
    await gateHarnessPrompt(gate, p, again.io)
    expect(again.state.answers.map(a => a[0])).toEqual(["approve"])
    expect(engine.get(record.id)?.status).toBe("consumed")
  })
})

describe("what the daemon reads", () => {
  it("a missing configuration is no configuration; a malformed one is not read as no rules", async () => {
    mkdirSync(join(home, "cfg"), { recursive: true })
    expect(await readConfigStrict(join(home, "cfg", "absent.json"))).toEqual({})
    writeFileSync(join(home, "cfg", "bad.json"), "{ not json")
    expect(await readConfigStrict(join(home, "cfg", "bad.json"))).toBe("unreadable")
    writeFileSync(join(home, "cfg", "list.json"), "[]")
    expect(await readConfigStrict(join(home, "cfg", "list.json"))).toBe("unreadable")
  })

  it("the journal says rules were sealed once, read only from where it grew", () => {
    const dir = join(home, "journal")
    mkdirSync(join(dir, "audit"), { recursive: true })
    const log = join(dir, "audit", "audit-log.jsonl")
    expect(journalHasRuleChange(dir)).toBe(false)
    writeFileSync(log, '{"action":"approval:decided"}\n')
    expect(journalHasRuleChange(dir)).toBe(false)
    appendFileSync(log, '{"action":"approval.rule_changed"}\n')
    expect(journalHasRuleChange(dir)).toBe(true)
  })
})

describe("the app tool site, end to end", () => {
  const sample = (approval = "always", mutates: string[] = ["data:write"]) => ({ id: "send_mail", name: "Send mail", version: "1.0.0", approval, mutates }) as never
  const APP = "crm"

  it("a written allow lets it through with one line and no card, however many times; no rule leaves the tool's own class", async () => {
    rules = sealed({ agents: { mailer: { rules: { "app:crm/send_mail": "allow" } } } })
    const gate = gateWith()
    const log = vi.fn()
    for (let i = 0; i < 100; i++) await authorizeAppTool(sample(), APP, { n: i }, { callGate: gate, callerSessionId: "sess_b", log, approvals: engine as never })
    expect(engine.list({ status: "pending" })).toHaveLength(0)
    expect(log).toHaveBeenCalledTimes(100)
    expect(log.mock.calls[0]![0]).toContain("rule=mailer:app:crm/send_mail")
    rules = undefined
    await expect(authorizeAppTool(sample(), APP, {}, { callGate: gate, callerSessionId: "sess_b", approvals: undefined })).rejects.toThrow(/approval engine/)
  })

  it("a deny refuses with the stable refusal; the action gate's own deny stays final", async () => {
    rules = sealed({ agents: { drafter: { rules: { "app:crm/send_mail": { decision: "deny", exception: ["owner"] } } } } })
    const err = await authorizeAppTool(sample(), APP, {}, { callGate: gateWith(), callerSessionId: "sess_a", approvals: engine as never }).catch(e => e as Error & { refusal?: { code: string; request?: unknown } })
    expect(err).toMatchObject({ name: "CallGateRefusal", refusal: { code: "rule_denied" } })
    expect(String((err as Error).message)).toContain("approval_request")
    const deny = { mode: "enforce", registry: { lookup: () => undefined }, decide: () => ({ verdict: "deny", reason: "unclassified", mode: "enforce", wouldDeny: true }), bypassed: () => {} } as never
    rules = sealed({ defaults: { rules: { "app:crm/send_mail": "allow" } } })
    const final = await authorizeAppTool(sample(), APP, {}, { callGate: gateWith(), callerSessionId: "sess_a", actionGate: deny }).catch(e => e as Error & { refusal?: { final: boolean } })
    // The site's own refusal comes first and keeps its pre-gate answer: no rule, not even an `allow`, lifts it.
    expect(final).toMatchObject({ message: expect.stringContaining("unclassified") })
    expect((final as { refusal?: unknown }).refusal).toBeUndefined()
  })

  it("an ask opens the request with the rule's responders; the answer lets the call through once", async () => {
    rules = sealed({ defaults: { rules: { "app:crm/send_mail": { decision: "ask", approver: ["owner"] } } } })
    const gate = gateWith()
    const done = authorizeAppTool(sample("auto", []), APP, { n: 1 }, { callGate: gate, callerSessionId: "sess_a", approvals: engine as never })
    await vi.waitFor(() => expect(engine.list({ status: "pending" })).toHaveLength(1))
    const [pending] = engine.list({ status: "pending" })
    expect(pending).toMatchObject({ pendingResponder: "owner", policyRuleIds: ["defaults:app:crm/send_mail"], target: SEND })
    await engine.decideByChannel(pending!.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await expect(done).resolves.toBeUndefined()
    expect(engine.get(pending!.id)?.status).toBe("consumed")
  })
})

describe("every site goes through the one resolution", () => {
  // The list of the places the daemon lets a tool through, asks, or refuses it. A new site is added here, or it does not exist.
  const SITES: Array<[string, RegExp]> = [
    ["apps/tool-approval.ts", /\.check\(\{\s*site: "app"/],
    ["permissions/imported-call-gate.ts", /\.check\(\{\s*site: "imported"/],
    ["tools/tool-deny-gate.ts", /gate\.check\(call\)/],
    ["approvals/call-gate/harness.ts", /gate\.check\(callOf\(/],
    ["sessions/sessions.ts", /gateHarnessPrompt\(installedCallGate\(\)/],
    ["approvals/tools.ts", /\.check\(\{ site: "daemon"/],
  ]
  it.each(SITES)("%s asks the gate", (file, pattern) => {
    const src = readFileSync(join(__dirname, "..", file), "utf8")
    expect(src).toMatch(pattern)
  })

  it("nothing else resolves the rules: only the gate and the explanation read them", () => {
    const callers = execFileSync("grep", ["-rlE", "resolvePolicy\\(", join(__dirname, ".."), "--include=*.ts"], { encoding: "utf8" })
      .split("\n").filter(f => f !== "" && !f.includes("__tests__") && !f.includes("/rules/resolve.ts")).map(f => f.slice(join(__dirname, "..").length + 1)).sort()
    expect(callers).toEqual(["approvals/call-gate/gate.ts", "approvals/rules/explain.ts"])
  })
})

describe("the imported site under a block no rule of which names the tool", () => {
  const guard = async (block: unknown) => {
    rules = sealed(block)
    const { createImportedCallGuard } = await import("../permissions/imported-call-gate.js")
    const registry = { get: (id: string) => (id === "sess_a" ? { operator: OPERATORS.sess_a } : undefined) }
    return createImportedCallGuard({ registry: registry as never, workspace: home, toolModes: {}, callGate: gateWith(), log: () => {} })
  }
  const run = (g: Awaited<ReturnType<typeof guard>>) => g({ alias: "crm", toolName: "list", args: {}, context: { callerSessionId: "sess_a" } } as never)

  it("asks the owner (AIP-7 step 5); a written `*` or rule changes that; a hooks allow does not", async () => {
    const asked = await run(await guard({ defaults: { rules: { "app:other/thing": "deny" } } }))
    expect(asked).toMatchObject({ allow: false })
    expect((asked as { reason: string }).reason).toMatch(/requires approval|no approvals engine/)
    expect(await run(await guard({ defaults: { "*": "allow" } }))).toMatchObject({ allow: true })
    expect(await run(await guard({ defaults: { rules: { "crm/list": "allow" } } }))).toMatchObject({ allow: true })
  })
})

describe("approval_request { exception } takes nothing beside it", () => {
  it("another field is refused, not ignored", async () => {
    const server = new McpServer({ name: "t", version: "1" })
    registerApprovalTools(server, { engine, callerSessionId: "sess_a" })
    const client = new Client({ name: "c", version: "1" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    const out = await client.callTool({ name: "approval_request", arguments: { exception: { refusal: "ref_x" }, target: SEND, payload: { n: 1 } } })
    expect(JSON.parse((out.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ code: "field_not_allowed" })
  })
})

describe("approval_request { exception } wakes the session that asked", () => {
  const DENY_A = { agents: { drafter: { rules: { [SEND]: { decision: "deny", exception: ["owner"] } } } } }
  const connect = async (callerSessionId: string) => {
    const server = new McpServer({ name: "t", version: "1" })
    registerApprovalTools(server, { engine, callerSessionId })
    const client = new Client({ name: "c", version: "1" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    return client
  }
  const text = (out: unknown) => JSON.parse(((out as { content: Array<{ text: string }> }).content)[0]!.text) as Record<string, unknown>

  it("the exception request carries the wake and says so; wake: false is refused beside it", async () => {
    rules = sealed(DENY_A)
    const gate = gateWith()
    installCallGate(gate)
    const first = await gate.check(call())
    if (first.kind !== "refuse") throw new Error("expected a refusal")
    const refusal = first.refusal.request!.input.exception.refusal
    const client = await connect("sess_a")

    const refused = text(await client.callTool({ name: "approval_request", arguments: { exception: { refusal }, wake: false } }))
    expect(refused).toMatchObject({ code: "field_not_allowed" })

    const opened = text(await client.callTool({ name: "approval_request", arguments: { exception: { refusal } } }))
    expect(opened).toMatchObject({ kind: "exception", wakeSet: true })
    expect(engine.get(opened.id as string)?.wake).toEqual({ sessionId: "sess_a" })
  })
})

describe("an approved exception is for the rule it departed from", () => {
  const DENY_A = { agents: { drafter: { rules: { [SEND]: { decision: "deny", exception: ["owner"] } } } } }
  async function approveFor(gate: CallGate) {
    const first = await gate.check(call())
    if (first.kind !== "refuse") throw new Error("expected a refusal")
    const open = gate.exception(first.refusal.request!.input.exception.refusal, "sess_a")
    const { record } = engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId: "sess_a" })
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    return record.id
  }

  it("the same rule: the exception passes once", async () => {
    rules = sealed(DENY_A)
    const gate = gateWith()
    const id = await approveFor(gate)
    expect(await gate.check(call())).toMatchObject({ kind: "approved", id })
  })

  it("the rule set to `none` after the yes: a normal refusal, and the exception is not used", async () => {
    rules = sealed(DENY_A)
    const gate = gateWith()
    const id = await approveFor(gate)
    rules = sealed({ agents: { drafter: { rules: { [SEND]: { decision: "deny", exception: "none" } } } } })
    expect(await gate.check(call())).toMatchObject({ kind: "refuse", refusal: { exception: "none" } })
    rules = sealed(DENY_A)
    expect(await gate.check(call())).toMatchObject({ kind: "approved", id })
  })

  it("another deny rule added after the yes: not the rule the owner agreed to depart from", async () => {
    rules = sealed(DENY_A)
    const gate = gateWith()
    const id = await approveFor(gate)
    rules = sealed({ agents: { drafter: { rules: { "app:crm/*": { decision: "deny", exception: ["owner"] } } } } })
    const g = await gate.check(call())
    expect(g.kind).toBe("refuse")
    expect(engine.get(id)?.status).not.toBe("consumed")
  })
})

describe("a written \"*\" has a name of its own", () => {
  const STAR = (layer: "defaults" | "agents") => layer === "defaults"
    ? { defaults: { "*": "deny", exception: ["owner"] } }
    : { agents: { drafter: { "*": "deny", exception: ["owner"] } } }
  async function approveFor(gate: CallGate) {
    const first = await gate.check(call())
    if (first.kind !== "refuse") throw new Error("expected a refusal, got " + JSON.stringify(first))
    expect(first.refusal.rule).toMatch(/:\*$/)
    const open = gate.exception(first.refusal.request!.input.exception.refusal, "sess_a")
    const { record } = engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId: "sess_a" })
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    return record.id
  }

  it("the same `*` passes once; a `*` moved to another layer after the yes is refused and the exception is not used", async () => {
    rules = sealed(STAR("defaults"))
    const gate = gateWith()
    const id = await approveFor(gate)
    rules = sealed(STAR("agents"))
    expect(await gate.check(call())).toMatchObject({ kind: "refuse" })
    expect(engine.get(id)?.status).not.toBe("consumed")
    rules = sealed(STAR("defaults"))
    expect(await gate.check(call())).toMatchObject({ kind: "approved", id })
  })

  it("the name changes neither the implied default nor who wins: no `*` stays unnamed and path-only for a harness prompt", async () => {
    rules = sealed({ defaults: { rules: { "app:other/thing": "deny" } } })
    const g = await gateWith().check({ site: "harness", target: "harness:claude/Write", payload: {}, sessionId: "sess_unattested", pathWithoutRule: true })
    expect(g.kind).toBe("path")
    rules = sealed({ defaults: { "*": "deny", rules: { [SEND]: "allow" } }, agents: { drafter: { rules: { [SEND]: "ask" } } } })
    expect(await gateWith().check(call())).toMatchObject({ kind: "ask", open: { facts: { policyRuleId: "drafter:app:crm/send_mail" } } })
  })

  it("an answer with no rule name recognises no exception: a policy-declared deny, same session, is refused again after the yes", async () => {
    // A real answer with no name: the tool's own `policy:` default says deny and no written rule names the call.
    rules = sealed({ defaults: { rules: { "app:other/thing": "ask" } } })
    const gate = gateWith()
    const policyCall = (): GateCall => call({ declaredDefault: "policy:no-mail", policyVerdict: async () => "deny" })
    const first = await gate.check(policyCall())
    if (first.kind !== "refuse") throw new Error("expected a refusal, got " + JSON.stringify(first))
    expect(first.refusal.rule).toBeUndefined()
    const open = gate.exception(first.refusal.request!.input.exception.refusal, "sess_a")
    const { record } = engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId: "sess_a" })
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    expect(engine.get(record.id)).toMatchObject({ status: "approved" })
    expect((await gate.check(policyCall())).kind).toBe("refuse")
    expect(engine.get(record.id)?.status).not.toBe("consumed")
  })

})

describe("an explicit refusal of a site holds against a rule", () => {
  const ALLOW = { defaults: { rules: { SEND_TARGET: "allow" } } }
  const allowAll = () => sealed({ defaults: { rules: { [SEND]: "allow", "daemon:t/tool": "allow", "mcp:srv/tool": "allow" } } })

  it("the app site: an action-gate deny stays its own, with an allow written", async () => {
    rules = allowAll()
    const deny = { mode: "enforce", registry: { lookup: () => undefined }, decide: () => ({ verdict: "deny", reason: "unclassified", mode: "enforce", wouldDeny: true }), bypassed: () => {} } as never
    const err = await authorizeAppTool({ id: "send_mail", name: "m", version: "1.0.0", approval: "always", mutates: [] } as never, "crm", {}, { callGate: gateWith(), callerSessionId: "sess_a", actionGate: deny }).catch(e => e as Error)
    expect(String((err as Error).message)).toContain("unclassified")
    expect((err as { refusal?: unknown }).refusal).toBeUndefined()
  })

  it("the daemon-tool site: an AIP-38 deny grant stays its own refusal under a block `allow`", async () => {
    const { toolDenyGrants } = await import("@agentproto/operator")
    rules = sealed({ defaults: { rules: { "agentproto/config_get": "allow" } } })
    installCallGate(gateWith())
    const raw = new McpServer({ name: "t", version: "1" })
    const wrapped = withToolDenyGate(raw, toolDenyGrants([{ kind: "mcp", server: "agentproto", deny: ["config_get"] }]), "sess_a")
    const ran = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }))
    wrapped.tool("config_get", "x", { v: z.string().optional() }, ran)
    const client = new Client({ name: "c", version: "1" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([raw.connect(a), client.connect(b)])
    const out = await client.callTool({ name: "config_get", arguments: {} })
    expect(out.isError).toBe(true)
    expect(JSON.parse((out.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ error: "tool_denied", rule: "policy.explicit-deny" })
    expect(ran).not.toHaveBeenCalled()
  })

  it("the imported site: an AIP-38 deny grant and an action-gate deny stay their own refusals under a block `allow`", async () => {
    const { toolDenyGrants } = await import("@agentproto/operator")
    const { createImportedCallGuard } = await import("../permissions/imported-call-gate.js")
    rules = sealed({ defaults: { rules: { "imported:crm/list": "allow", "imported:crm/other": "allow" } } })
    const registry = { get: (id: string) => (id === "sess_a" ? { operator: OPERATORS.sess_a, toolDenyGrants: toolDenyGrants([{ kind: "mcp", server: "crm", deny: ["list"] }]) } : undefined) }
    const g = createImportedCallGuard({ registry: registry as never, workspace: home, toolModes: {}, callGate: gateWith(), log: () => {} })
    const grant = await g({ alias: "crm", toolName: "list", args: {}, context: { callerSessionId: "sess_a" } } as never)
    expect(grant).toMatchObject({ allow: false })
    expect((grant as { reason: string }).reason).not.toContain("approval_request")
    const deny = { mode: "enforce", registry: { lookup: () => undefined }, decide: () => ({ verdict: "deny", reason: "unclassified", mode: "enforce", wouldDeny: true }), bypassed: () => {} } as never
    const g2 = createImportedCallGuard({ registry: registry as never, workspace: home, toolModes: {}, callGate: gateWith(), actionGate: deny, log: () => {} })
    const act = await g2({ alias: "crm", toolName: "other", args: {}, context: { callerSessionId: "sess_a" } } as never)
    expect(act).toMatchObject({ allow: false })
    expect((act as { reason: string }).reason).toContain("unclassified")
  })

  it("the gate keeps `explicitDenial` as a second protection under an allow", async () => {
    rules = allowAll()
    expect(await gateWith().check(call({ explicitDenial: { source: "aip38", detail: "denied" } }))).toMatchObject({ kind: "refuse", refusal: { code: "explicit_denial", final: true } })
  })
})

describe("the harness prompt is always registered on a held session", () => {
  const io = (parked: boolean) => {
    const state = { parked, answers: [] as Array<[string, string | undefined]> }
    return { state, io: { parked: () => state.parked, park: () => { state.parked = true }, answer: (d: "approve" | "deny", f?: string) => { state.answers.push([d, f]); state.parked = false }, say: () => {} } }
  }
  const prompt = (over: Record<string, unknown> = {}) => ({ sessionId: "sess_a", harness: "claude", nameProved: true, toolName: "Write", toolCallId: "tcH", options: [{ optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }], command: undefined, rawInput: { path: "a.txt", content: "A" } as unknown, held: true, hookDeny: undefined as string | undefined, ...over })
  const WRITE_ASK = { defaults: { rules: { "harness:claude/Write": { decision: "ask", approver: ["owner"] } } } }
  const WRITE_DENY = { defaults: { rules: { "harness:claude/Write": { decision: "deny", exception: ["owner"] } } } }

  it("a rule `ask` leaves the prompt parked and answerable (reserved for the owner)", async () => {
    rules = sealed(WRITE_ASK)
    const x = io(true)
    await gateHarnessPrompt(gateWith(), prompt(), x.io)
    expect(x.state.answers).toEqual([])
    expect(x.state.parked).toBe(true)
    expect(ruledPermissionOf("tcH")?.state).toBe("ruled")
    forgetRuledPermission("tcH")
  })

  it("an approved exception is used once and the prompt answered; a prompt already answered consumes nothing", async () => {
    rules = sealed(WRITE_DENY)
    const gate = gateWith()
    const first = io(true)
    await gateHarnessPrompt(gate, prompt(), first.io)
    const open = gate.exception(/"refusal":"(ref_[a-f0-9]+)"/.exec(first.state.answers[0]![1]!)![1]!, "sess_a")
    const { record } = engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId: "sess_a" })
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    const gone = io(false)
    await gateHarnessPrompt(gate, prompt(), gone.io)
    expect(gone.state.answers).toEqual([])
    expect(engine.get(record.id)?.status).not.toBe("consumed")
    const live = io(true)
    await gateHarnessPrompt(gate, prompt(), live.io)
    expect(live.state.answers.map(a => a[0])).toEqual(["approve"])
    expect(engine.get(record.id)?.status).toBe("consumed")
  })

  it("a daemon-served tool: `allow` approves the prompt, `deny` refuses it with a refusal id, `ask` keeps it parked and reserved", async () => {
    const served = { toolName: "mcp__agentproto__config_get", rawInput: {}, command: undefined }
    const target = "harness:claude/mcp__agentproto__config_get"
    rules = sealed({ defaults: { rules: { [target]: "allow" } } })
    const allowed = io(true)
    await gateHarnessPrompt(gateWith(), prompt({ ...served, toolCallId: "tc_allow" }), allowed.io)
    expect(allowed.state.answers.map(a => a[0])).toEqual(["approve"])
    rules = sealed({ defaults: { rules: { [target]: { decision: "deny", exception: ["owner"] } } } })
    const denied = io(true)
    await gateHarnessPrompt(gateWith(), prompt({ ...served, toolCallId: "tc_deny" }), denied.io)
    expect(denied.state.answers.map(a => a[0])).toEqual(["deny"])
    expect(denied.state.answers[0]![1]).toMatch(/"refusal":"ref_[a-f0-9]+"/)
    rules = sealed({ defaults: { rules: { [target]: { decision: "ask", approver: ["owner"] } } } })
    const asked = io(true)
    await gateHarnessPrompt(gateWith(), prompt({ ...served, toolCallId: "tc_ask" }), asked.io)
    expect(asked.state.answers).toEqual([])
    expect(asked.state.parked).toBe(true)
    const ruledInfo = ruledPermissionOf("tc_ask")
    expect(ruledInfo).toMatchObject({ state: "ruled", responders: [{ who: "owner" }] })
    // A delegate nobody named cannot answer for the owner.
    const verdict = await delegateMayApprove(ruledInfo!, { operator: "operator:stranger", requesterOperator: OPERATORS.sess_a, parentOperator: undefined, resolveDelegation: () => ({}), nowMs: Date.now() })
    expect(verdict).toMatchObject({ ok: false, code: "not_a_responder" })
    forgetRuledPermission("tc_ask")
  })

  it("an approved exception is not used while a hooks.json gate fails, and stays usable; a passing gate uses it once", async () => {
    rules = sealed(WRITE_DENY)
    const gate = gateWith()
    const first = io(true)
    await gateHarnessPrompt(gate, prompt({ toolCallId: "tc_h0" }), first.io)
    const open = gate.exception(/"refusal":"(ref_[a-f0-9]+)"/.exec(first.state.answers[0]![1]!)![1]!, "sess_a")
    const { record } = engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId: "sess_a" })
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    const run = async (id: string, passed: boolean) => {
      const x = io(true)
      expectHookGate(id)
      const harness = gateHarnessPrompt(gate, prompt({ toolCallId: id, hookGate: true }), x.io)
      await settleHookGate(harness, id, passed, { parked: x.io.parked, answer: async d => x.io.answer(d), say: x.io.say })
      return x
    }
    const failing = await run("tc_h1", false)
    expect(failing.state.answers.map(a => a[0])).toEqual(["deny"])
    expect(engine.get(record.id)?.status).not.toBe("consumed")
    const passing = await run("tc_h2", true)
    expect(passing.state.answers.map(a => a[0])).toEqual(["approve"])
    expect(engine.get(record.id)?.status).toBe("consumed")
  })

  it("a broad rule `harness:claude/*: deny` refuses a daemon-served prompt too", async () => {
    rules = sealed({ defaults: { rules: { "harness:claude/*": { decision: "deny", exception: ["owner"] } } } })
    const x = io(true)
    await gateHarnessPrompt(gateWith(), prompt({ toolName: "mcp__agentproto__config_get", rawInput: {}, command: undefined, toolCallId: "tc_broad" }), x.io)
    expect(x.state.answers.map(a => a[0])).toEqual(["deny"])
  })

  it("a prompt already answered while the rules were read is neither parked again nor answered twice", async () => {
    rules = sealed({ defaults: { rules: { "harness:claude/Write": "deny" } } })
    const x = io(false)
    await gateHarnessPrompt(gateWith(), prompt({ toolCallId: "tc_gone" }), x.io)
    expect(x.state.answers).toEqual([])
    expect(x.state.parked).toBe(false)
  })

  it("a daemon-served tool: an exception for the harness target is used once and consumes nothing for the daemon target", async () => {
    const served = { toolName: "mcp__agentproto__config_set", rawInput: { key: "a" }, command: undefined }
    const harness = "harness:claude/mcp__agentproto__config_set"
    rules = sealed({ defaults: { rules: { [harness]: { decision: "deny", exception: ["owner"] }, "agentproto/config_set": { decision: "deny", exception: ["owner"] } } } })
    const gate = gateWith()
    const first = io(true)
    await gateHarnessPrompt(gate, prompt({ ...served, toolCallId: "tc_x" }), first.io)
    const open = gate.exception(/"refusal":"(ref_[a-f0-9]+)"/.exec(first.state.answers[0]![1]!)![1]!, "sess_a")
    const { record } = engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, { sessionId: "sess_a" })
    expect(open.target).toBe(harness)
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    // The daemon's own site still refuses its own target: the exception is not for it, and is not used there.
    expect(await gate.check({ site: "daemon", target: "agentproto/config_set", payload: { tool: "config_set", args: { key: "a" } }, sessionId: "sess_a" })).toMatchObject({ kind: "refuse" })
    expect(engine.get(record.id)?.status).not.toBe("consumed")
    const again = io(true)
    await gateHarnessPrompt(gate, prompt({ ...served, toolCallId: "tc_y" }), again.io)
    expect(again.state.answers.map(a => a[0])).toEqual(["approve"])
    expect(engine.get(record.id)?.status).toBe("consumed")
  })

})

describe("the implicit ask of step 5 on a harness prompt, for a session the daemon cannot name", () => {
  const harnessCall = (): GateCall => ({ site: "harness", target: "harness:claude/Write", payload: {}, sessionId: "sess_unattested", pathWithoutRule: true })

  it("a block no rule of which names the tool keeps today's path, even though the origin is rewritten to unidentified", async () => {
    rules = sealed({ defaults: { rules: { "app:other/thing": "deny" } } })
    const g = await gateWith().check(harnessCall())
    expect(g.kind).toBe("path")
  })

  it("a written `*` ask still reserves the prompt for the owner", async () => {
    rules = sealed({ defaults: { "*": "ask", rules: { "app:other/thing": "deny" } } })
    const g = await gateWith().check(harnessCall())
    expect(g).toMatchObject({ kind: "ask" })
    expect(g.kind === "ask" && g.open.facts.responders).toEqual([{ who: "owner" }])
  })
})
