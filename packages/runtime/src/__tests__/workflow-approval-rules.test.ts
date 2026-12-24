/**
 * What the written rules say about a workflow approval step (`workflow:<workflow>/<step>`), through the real call gate, the real
 * approvals engine, the real runner and the real `workflow_escalation_resolve` tool. Operators, sessions and rules are made up.
 *
 * - Only an `allow` rule that names a workflow target approves a step; a broad `allow` never does.
 * - A `deny` (broad or not) rejects the step; an `ask` names its responders and both doors enforce them.
 * - The session that launched the run never approves its own step.
 */

import { describe, it, expect, afterEach, vi } from "vitest"
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { ApprovalCardInput, RuntimeWorkflow } from "@agentproto/workflow-runtime"
import { createWorkflowRunner } from "../orchestration/workflow-runner.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createAppRegistry } from "../apps/registry.js"
import { readAppStateEvents } from "../apps/state.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createCallGate } from "../approvals/call-gate/gate.js"
import { namesWorkflowTarget } from "../approvals/workflow-requests/ruling.js"
import { createLazyWorkflowRequests, createWorkflowRequests } from "../approvals/workflow-requests/requests.js"
import { registerWorkflowEscalationResolveTool } from "../approvals/answer-tools.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import type { RulesInput } from "../approvals/rules/types.js"
import type { SessionsRegistry, SessionDescriptor } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

function makeMockRegistry(): SessionsRegistry {
  const descriptors = new Map<string, SessionDescriptor>()
  return {
    spawn: vi.fn(),
    register: vi.fn(),
    spawnAgent: vi.fn((input) => {
      const id = "sess_prep"
      descriptors.set(id, {
        id,
        kind: "agent-cli",
        workspaceSlug: "test",
        command: "mock",
        pid: null,
        status: "running",
        startedAt: new Date().toISOString(),
        cwd: input.cwd,
      })
      return descriptors.get(id)!
    }),
    spawnPty: vi.fn(),
    sendPrompt: vi.fn(async () => {}),
    enqueuePrompt: vi.fn(),
    list: vi.fn(() => []),
    get: vi.fn((id) => descriptors.get(id)),
    attach: vi.fn(() => null),
    attachPty: vi.fn(() => null),
    findByIdOrName: vi.fn((q) => descriptors.get(q)),
    writeTerminalInput: vi.fn(() => false),
    readTerminalOutput: vi.fn(async () => ({ lines: [], nextCursor: 0 })),
    tailLines: vi.fn(async () => ({ lines: [], nextCursor: 0, skipped: 0 })),
    kill: vi.fn(),
    forget: vi.fn(),
    shutdown: vi.fn(),
  } as unknown as SessionsRegistry
}

function makeMockAdapter(): AgentAdapterResolver {
  return vi.fn(async (_slug: string) => ({
    startSession: async () => ({
      sessionId: "adapter_prep",
      send: async function* () {},
      cancel: async () => {},
      close: async () => {},
    }),
    commandPreview: "mock-adapter",
  }))
}

const inRootTmpBase = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "node_modules",
)

const APP_ID = "@test/approval-app"
let tmpDir: string
/** Every file under a folder with its size and mtime: two equal snapshots in a row mean nothing is writing there any more. */
function snapshot(dir: string): string {
  const out: string[] = []
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name)
      const st = statSync(p, { throwIfNoEntry: false })
      if (!st) continue
      out.push(`${p}:${st.size}:${st.mtimeMs}`)
      if (st.isDirectory()) walk(p)
    }
  }
  try { walk(dir) } catch { /* a folder removed under us is quiet enough */ }
  return out.join("\n")
}

/** The engine and the runner write after the assertion that ends a test (a request closed, a ledger line). Wait until they stopped. */
async function quiet(dir: string): Promise<void> {
  let last = snapshot(dir)
  for (let still = 0, i = 0; still < 4 && i < 200; i++) {
    await new Promise(res => setTimeout(res, 25))
    const now = snapshot(dir)
    still = now === last ? still + 1 : 0
    last = now
  }
}

// `maxRetries` is only the safety net: the wait above is what makes the removal quiet.
afterEach(async () => {
  if (!tmpDir) return
  await quiet(tmpDir)
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

const TARGET = "workflow:rules-wf/signoff"
const OWNER = { ipAddress: "127.0.0.1", userAgent: "test", actorId: "owner" }
type Row = { operator?: string; operatorProved?: boolean; parentSessionId?: string }
const ROWS: Record<string, Row> = {
  sess_req: { operator: "operator:writer", operatorProved: true },
  sess_req2: { operator: "operator:writer", operatorProved: true },
  sess_ed: { operator: "operator:editor", operatorProved: true },
  sess_other: { operator: "operator:other", operatorProved: true },
}
const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })

const engines: ApprovalsEngine[] = []
afterEach(() => {
  for (const e of engines.splice(0)) e.dispose()
})

const approvalStep = (onApprove: string, onReject: string) => ({
  kind: "approval" as const, id: "signoff", prompt: () => "Approve the release?", approvers: [] as string[],
  onApprove: [{ kind: "transform" as const, id: "yes", compute: () => onApprove }],
  onReject: [{ kind: "transform" as const, id: "no", compute: () => onReject }],
})

async function ledgered<T>(read: () => Promise<T[]>): Promise<T[]> {
  let l = await read()
  for (let i = 0; i < 100 && l.length === 0; i++) { await new Promise(res => setTimeout(res, 20)); l = await read() }
  return l
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 250 && !check(); i++) await new Promise(res => setTimeout(res, 20))
  if (!check()) throw new Error(`never: ${what}`)
}

function boot(rules: RulesInput | "unreadable", opts: { noEngine?: boolean; checkThrows?: boolean; wfId?: string; card?: ApprovalCardInput } = {}) {
  const wfId = opts.wfId ?? "rules-wf"
  tmpDir = mkdtempSync(join(inRootTmpBase, ".workflow-approval-rules-"))
  const path = join(tmpDir, "WORKFLOW.md")
  writeFileSync(path, `---\nname: Rules\nid: ${wfId}\ndescription: One approval.\nversion: 0.1.0\ninputs: {}\noutputs: {}\nsteps:\n  - id: signoff\n    kind: approval\n    prompt: Approve?\n    approvers:\n      - role: maintainer\n    timeout_ms: 600000\n---\n`, "utf8")
  const bus = createSessionEventBus()
  const engine = createApprovalsEngine({
    homeDir: join(tmpDir, "approvals"),
    sessionEvents: bus,
    channels: [WEB_CLICK_CHANNEL, UI_CARD_CHANNEL],
    owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, actor) => actor === "owner" },
    operatorOfSession: id => ROWS[id]?.operator,
    resolveDelegation: operator => (operator === "operator:editor" || operator === "operator:other" || operator === "operator:writer" ? { id: `g_${operator}` } : undefined),
    delegationHolders: async () => [{ operator: "operator:editor" }, { operator: "operator:other" }, { operator: "operator:writer" }],
  })
  engines.push(engine)
  const gate = createCallGate({
    loadRules: async () => (rules === "unreadable" ? rules : { input: rules, sealMissing: false }),
    chainOf: id => ({ agent: id !== undefined && ROWS[id] ? { operator: ROWS[id]!.operator } : {}, launchers: [] }),
    attestedOperatorOf: id => ROWS[id]?.operator,
    findApprovalForCall: q => engine.findApprovalForCall(q),
  })
  // `checkThrows`: the gate itself fails (not a rules file that cannot be read): the step is ruled `unreadable` by the hook's catch.
  const readGate = opts.checkThrows ? { ...gate, check: async () => { throw new Error("the gate failed") } } as unknown as typeof gate : gate
  const requests = opts.noEngine ? createLazyWorkflowRequests(() => { throw new ReferenceError("engine not composed") }, undefined, () => readGate) : createWorkflowRequests({ engine, gate: () => readGate })
  const appRegistry = createAppRegistry()
  appRegistry.upsertApp({ appId: APP_ID, dir: tmpDir, dataDir: join(tmpDir, "data"), agents: [], workflows: [{ id: wfId, path }], unvalidatedAgentTools: [] })
  const runner = createWorkflowRunner({
    registry: makeMockRegistry(), sessionEvents: bus, resolveAgentAdapter: makeMockAdapter(), appRegistry, approvalRequests: requests,
    compileWorkflow: (handle): RuntimeWorkflow => ({ id: handle.id, steps: [{ ...approvalStep("approved-path", "rejected-path"), ...(opts.card ? { card: () => opts.card! } : {}) }] }),
  })
  const ledger = async () => (await readAppStateEvents({ appId: APP_ID, dir: tmpDir, dataDir: join(tmpDir, "data") })).events.filter(e => e.kind === "approval")
  const cardOf = () => engine.list().find(r => r.kind === "workflow-step")
  /** `workflow_escalation_resolve` as a delegate (an orchestrator in its own scope), or as the operator when `as` is absent. */
  async function resolveAs(as: string | undefined, args: Record<string, unknown>) {
    const server = new McpServer({ name: "t", version: "1" })
    registerWorkflowEscalationResolveTool(server, {
      registry: { get: (id: string) => ROWS[id] } as unknown as SessionsRegistry,
      isSessionInScope: () => true,
      ...(as !== undefined ? { callerScope: { ownerSessionId: as } } : {}),
      delegatedAnswers: { resolveDelegation: async operator => (operator === "operator:editor" || operator === "operator:other" || operator === "operator:writer" ? {} : undefined) },
    }, runner)
    const client = new Client({ name: "c", version: "1" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    const out = await client.callTool({ name: "workflow_escalation_resolve", arguments: args })
    const text = (out.content as Array<{ text: string }>)[0]!.text
    try { return JSON.parse(text) as Record<string, unknown> } catch { throw new Error(text) }
  }
  return { runner, path, engine, ledger, cardOf, resolveAs }
}

const startedBy = (b: ReturnType<typeof boot>, sessionId = "sess_req") => b.runner.startFromFile({ path: b.path, appRunId: "apprun_1", callerSessionId: sessionId })

describe("an allow rule and a workflow step", () => {
  it("a rule that names the step approves it: the run resumes, no request is opened, the ledger says the rule did", async () => {
    const b = boot(sealed({ defaults: { rules: { [TARGET]: "allow" } } }))
    const started = await startedBy(b)
    await until(() => b.runner.status(started.runId)?.status === "done", "run done")
    expect(b.cardOf()).toBeUndefined()
    const l = await ledgered(b.ledger)
    expect(l).toHaveLength(1)
    expect(l[0]).toMatchObject({ by: "system", payload: { approved: true, who: "rule" } })
  })

  it("workflow:<id>/* names every step of that workflow", async () => {
    const b = boot(sealed({ defaults: { rules: { "workflow:rules-wf/*": "allow" } } }))
    const started = await startedBy(b)
    await until(() => b.runner.status(started.runId)?.status === "done", "run done")
    expect(b.cardOf()).toBeUndefined()
  })

  it("a broad allow (the fallback, a default for everything) approves nothing: the step stays parked and is asked as without rules", async () => {
    for (const block of [{ defaults: { "*": "allow" } }, { defaults: { rules: { "workflow:*": "allow" } } }, { defaults: { rules: { "*": "allow" } } }]) {
      const b = boot(sealed(block))
      const started = await startedBy(b)
      await until(() => b.cardOf() !== undefined, "the request")
      expect(b.runner.status(started.runId)?.status).toBe("awaiting-approval")
      expect(b.cardOf()).toMatchObject({ status: "pending", target: TARGET })
      engines.pop()!.dispose()
    }
  })
})

describe("a deny rule and a workflow step", () => {
  it("rejects the step (even a broad deny): the reject branch runs, the ledger says the rule refused", async () => {
    for (const block of [{ defaults: { rules: { [TARGET]: "deny" } } }, { defaults: { "*": "deny" } }]) {
      const b = boot(sealed(block))
      const started = await startedBy(b)
      await until(() => b.runner.status(started.runId)?.status === "done", "run done")
      expect(b.cardOf()).toBeUndefined()
      const l = await ledgered(b.ledger)
      expect(l[0]).toMatchObject({ by: "system", payload: { approved: false, who: "rule" } })
      engines.pop()!.dispose()
    }
  })
})

describe("an ask rule that names its responders", () => {
  const ASK = sealed({ defaults: { rules: { [TARGET]: { decision: "ask", approver: ["operator://editor"] } } } })

  it("the request carries the responders and the rule", async () => {
    const b = boot(ASK)
    await startedBy(b)
    await until(() => b.cardOf() !== undefined, "the request")
    expect(b.cardOf()).toMatchObject({ target: TARGET, policyRuleId: expect.stringContaining(TARGET) })
    expect(b.cardOf()?.responders).toBeDefined()
  })

  it("request door: the named delegate says yes, the run resumes by delegation; the run's own operator is refused", async () => {
    const b = boot(ASK)
    const started = await startedBy(b)
    await until(() => b.cardOf() !== undefined, "the request")
    const card = b.cardOf()!
    await expect(b.engine.decideByDelegate(card.id, { operator: "operator:other", sessionId: "sess_other" }, "approve")).rejects.toThrow()
    await expect(b.engine.decideByDelegate(card.id, { operator: "operator:writer", sessionId: "sess_req2" }, "approve")).rejects.toThrow()
    expect(b.runner.status(started.runId)?.status).toBe("awaiting-approval")
    await b.engine.decideByDelegate(card.id, { operator: "operator:editor", sessionId: "sess_ed" }, "approve")
    await until(() => b.runner.status(started.runId)?.status === "done", "run done")
    const l = await ledgered(b.ledger)
    expect(l[0]).toMatchObject({ by: "delegated", payload: { approved: true, who: expect.stringContaining("operator:editor") } })
  })

  it("a delegate's refusal with a reason: the reject branch runs and the reason is the note in the ledger", async () => {
    const b = boot(ASK)
    const started = await startedBy(b)
    await until(() => b.cardOf() !== undefined, "the request")
    await b.engine.decideByDelegate(b.cardOf()!.id, { operator: "operator:editor", sessionId: "sess_ed" }, "deny", "the diff is not reviewed")
    await until(() => b.runner.status(started.runId)?.status === "done", "run done")
    const l = await ledgered(b.ledger)
    expect(l[0]).toMatchObject({ by: "delegated", payload: { approved: false, note: "the diff is not reviewed" } })
  })

  it("tool door: a delegate that is not a named responder is refused, the named one answers", async () => {
    const b = boot(ASK)
    const started = await startedBy(b)
    await until(() => b.cardOf() !== undefined, "the request")
    const approvalId = b.runner.status(started.runId)!.awaitingApproval!.approvalId
    expect(await b.resolveAs("sess_other", { runId: started.runId, approvalId, approved: true })).toMatchObject({ error: "not_a_responder" })
    expect(b.runner.status(started.runId)?.status).toBe("awaiting-approval")
    expect(await b.resolveAs("sess_ed", { runId: started.runId, approvalId, approved: true })).toMatchObject({ ok: true })
    await until(() => b.runner.status(started.runId)?.status === "done", "run done")
    expect(b.cardOf()?.status).toBe("cancelled")
  })

  it("tool door: a no is always allowed, and the owner (the operator's own call) is never held to the responders", async () => {
    const b = boot(ASK)
    const started = await startedBy(b)
    await until(() => b.cardOf() !== undefined, "the request")
    const approvalId = b.runner.status(started.runId)!.awaitingApproval!.approvalId
    expect(await b.resolveAs("sess_other", { runId: started.runId, approvalId, approved: false })).toMatchObject({ ok: true })
    const second = boot(ASK)
    const s2 = await startedBy(second)
    await until(() => second.cardOf() !== undefined, "the request")
    expect(await second.resolveAs(undefined, { runId: s2.runId, approvalId: second.runner.status(s2.runId)!.awaitingApproval!.approvalId, approved: true })).toMatchObject({ ok: true })
  })

  it("tool door: the session that launched the run never approves its own step, even as a named responder", async () => {
    const own = sealed({ defaults: { rules: { [TARGET]: { decision: "ask", approver: ["delegate"] } } } })
    const b = boot(own)
    const started = await startedBy(b, "sess_ed")
    await until(() => b.cardOf() !== undefined, "the request")
    const approvalId = b.runner.status(started.runId)!.awaitingApproval!.approvalId
    expect(await b.resolveAs("sess_ed", { runId: started.runId, approvalId, approved: true })).toMatchObject({ error: "self_approval" })
    expect(b.runner.status(started.runId)?.status).toBe("awaiting-approval")
    expect(await b.resolveAs("sess_other", { runId: started.runId, approvalId, approved: true })).toMatchObject({ ok: true })
  })

  it("tool door: another session of the launcher's own operator is refused as the same identity", async () => {
    const b = boot(sealed({ defaults: { rules: { [TARGET]: { decision: "ask", approver: ["delegate"] } } } }))
    const started = await startedBy(b, "sess_req")
    await until(() => b.cardOf() !== undefined, "the request")
    const approvalId = b.runner.status(started.runId)!.awaitingApproval!.approvalId
    expect(await b.resolveAs("sess_req2", { runId: started.runId, approvalId, approved: true })).toMatchObject({ error: "not_a_responder" })
  })

  it("tool door: a step with no rule keeps today's behaviour for a delegate", async () => {
    const b = boot(sealed({ defaults: { "*": "allow" } }))
    const started = await startedBy(b)
    await until(() => b.cardOf() !== undefined, "the request")
    const approvalId = b.runner.status(started.runId)!.awaitingApproval!.approvalId
    expect(await b.resolveAs("sess_req", { runId: started.runId, approvalId, approved: true })).toMatchObject({ ok: true })
  })
})

describe("rules that cannot be read", () => {
  it("the step is never approved: the request is for the owner alone, a delegate is refused, the owner answers", async () => {
    const b = boot("unreadable")
    const started = await startedBy(b)
    await until(() => b.cardOf() !== undefined, "the request")
    expect(b.runner.status(started.runId)?.status).toBe("awaiting-approval")
    const approvalId = b.runner.status(started.runId)!.awaitingApproval!.approvalId
    expect(await b.resolveAs("sess_ed", { runId: started.runId, approvalId, approved: true })).toMatchObject({ error: "not_a_responder" })
    expect(await b.resolveAs(undefined, { runId: started.runId, approvalId, approved: true })).toMatchObject({ ok: true })
  })
})

describe("the gate itself fails", () => {
  it("the step is ruled unreadable: never approved, the request is for a human only, no delegate through either door", async () => {
    const b = boot(sealed({ defaults: { "*": "allow" } }), { checkThrows: true })
    const started = await startedBy(b)
    await until(() => b.cardOf() !== undefined, "the request")
    expect(b.runner.status(started.runId)?.status).toBe("awaiting-approval")
    const card = b.cardOf()!
    // request door: no delegate, whichever session it is
    for (const [operator, sessionId] of [["operator:editor", "sess_ed"], ["operator:other", "sess_other"], ["operator:writer", "sess_req2"]] as const)
      await expect(b.engine.decideByDelegate(card.id, { operator, sessionId }, "approve")).rejects.toThrow()
    // tool door: the launcher, a named-looking delegate and another delegate are all refused
    const approvalId = b.runner.status(started.runId)!.awaitingApproval!.approvalId
    for (const as of ["sess_req", "sess_ed", "sess_other"]) expect(await b.resolveAs(as, { runId: started.runId, approvalId, approved: true }), as).toHaveProperty("error")
    expect(b.runner.status(started.runId)?.status).toBe("awaiting-approval")
    expect(await b.resolveAs(undefined, { runId: started.runId, approvalId, approved: true })).toMatchObject({ ok: true })
  })
})

describe("what the card says about who answers", () => {
  it("with an ask rule the card names the enforced responders and still labels the declared approvers as not enforced", async () => {
    const b = boot(sealed({ defaults: { rules: { [TARGET]: { decision: "ask", approver: ["operator://editor"] } } } }))
    await startedBy(b)
    await until(() => b.cardOf() !== undefined, "the request")
    const text = JSON.stringify(b.cardOf())
    expect(text).toMatch(/responders enforced/)
    expect(text).toMatch(/operator:\/\/editor/)
    expect(text).toMatch(/declared approvers \(not enforced\)/)
    expect(text).toMatch(/the declared approvers are not/)
  })

  it("without a rule the card only says the declared approvers are not enforced", async () => {
    const b = boot(sealed({ defaults: { "*": "allow" } }))
    await startedBy(b)
    await until(() => b.cardOf() !== undefined, "the request")
    const text = JSON.stringify(b.cardOf())
    expect(text).not.toMatch(/responders enforced/)
    expect(text).toMatch(/declared approvers \(not enforced\)/)
    expect(text).toMatch(/Declared approvers are not enforced/)
  })
})

describe("a full declared card never pushes out the lines about who answers", () => {
  const long = "w".repeat(54)
  const card = (n: number): ApprovalCardInput => ({
    declaration: {},
    args: Object.fromEntries(Array.from({ length: n }, (_, i) => [`v${i}`, { available: true as const, value: "y".repeat(450) }])),
  })
  it("with an ask rule and twenty long declared values, the responders line is whole, under the same title as without a card", async () => {
    const wfId = `rules-${long}`
    const target = `workflow:${wfId}/signoff`
    const rules = () => sealed({ defaults: { rules: { [target]: { decision: "ask", approver: ["operator://editor"] } } } })
    const titles = async (withCard: boolean) => {
      const b = boot(rules(), { wfId, ...(withCard ? { card: card(20) } : {}) })
      await startedBy(b)
      await until(() => b.cardOf() !== undefined, "the request")
      const secs = ((b.cardOf() as unknown as { preview: { sections: Array<{ title: string; text: string }> } }).preview.sections)
      return secs
    }
    const plain = await titles(false)
    const full = await titles(true)
    const own = (secs: Array<{ title: string; text: string }>) => secs.find(s => s.title.includes("responders enforced"))
    expect(own(plain)).toBeDefined()
    expect(own(full)?.title).toBe(own(plain)?.title)
    expect(own(full)?.title).toContain("responders enforced (rule ")
    expect(own(full)?.text).toBe(own(plain)?.text)
    expect(full.find(s => s.title === "Prompt")?.text).toBe("Approve the release?")
    expect(full.find(s => s.title.startsWith("Argument \"declared approvers"))).toBeDefined()
    expect(full.find(s => s.title === "Cut")?.text).toMatch(/From the workflow/)
  })
})

describe("a run with no launching session (a schedule, the CLI)", () => {
  it("is read as an agent the daemon cannot name: a rule that names the step still approves it", async () => {
    const b = boot(sealed({ defaults: { rules: { [TARGET]: "allow" } } }))
    const started = await b.runner.startFromFile({ path: b.path, appRunId: "apprun_1" })
    await until(() => b.runner.status(started.runId)?.status === "done", "run done")
    expect(b.cardOf()).toBeUndefined()
  })
})

describe("a run with no launching session and an ask rule", () => {
  it("opens the request for the owner alone: the responders the rule names are not applied", async () => {
    const b = boot(sealed({ defaults: { rules: { [TARGET]: { decision: "ask", approver: ["operator://editor"] } } } }))
    const started = await b.runner.startFromFile({ path: b.path, appRunId: "apprun_1" })
    await until(() => b.cardOf() !== undefined, "the request")
    const card = b.cardOf()!
    await expect(b.engine.decideByDelegate(card.id, { operator: "operator:editor", sessionId: "sess_ed" }, "approve")).rejects.toThrow()
    const approvalId = b.runner.status(started.runId)!.awaitingApproval!.approvalId
    expect(await b.resolveAs("sess_ed", { runId: started.runId, approvalId, approved: true })).toHaveProperty("error")
    expect(b.runner.status(started.runId)?.status).toBe("awaiting-approval")
    expect(await b.resolveAs(undefined, { runId: started.runId, approvalId, approved: true })).toMatchObject({ ok: true })
  })
})

describe("which rule ids name a workflow target", () => {
  const wf = "rules-wf"
  const step = "signoff"
  it("only the exact step or workflow:<id>/* of this very workflow", () => {
    expect(namesWorkflowTarget("defaults:workflow:rules-wf/signoff", wf, step)).toBe(true)
    expect(namesWorkflowTarget("defaults:workflow:rules-wf/*", wf, step)).toBe(true)
    for (const id of [
      "defaults:workflow:*/signoff", "defaults:workflow:*", "defaults:workflow:*/*", "defaults:workflow:rules-*/signoff", "defaults:workflow:other-wf/signoff",
      "defaults:workflow:rules-wf/other", "defaults:*", "defaults:category:workflow",
      // a layer whose name ends in "workflow" gives no right to a broad pattern
      "my-workflow:app:*", "my:workflow:app:*", "workflow:rules-wf/signoff",
    ]) expect(namesWorkflowTarget(id, wf, step), id).toBe(false)
  })
  it("a broad pattern through the real gate does not approve", async () => {
    const b = boot(sealed({ defaults: { rules: { "workflow:*/signoff": "allow" } } }))
    const started = await startedBy(b)
    await until(() => b.cardOf() !== undefined, "the request")
    expect(b.runner.status(started.runId)?.status).toBe("awaiting-approval")
  })
})

describe("a rule is read without the approvals engine", () => {
  it("a deny rejects the step, a naming allow approves it, even though no request can be opened", async () => {
    for (const [rule, approved] of [["deny", false], ["allow", true]] as const) {
      const b = boot(sealed({ defaults: { rules: { [TARGET]: rule } } }), { noEngine: true })
      const started = await startedBy(b)
      await until(() => b.runner.status(started.runId)?.status === "done", "run done")
      const l = await ledgered(b.ledger)
      expect(l[0]).toMatchObject({ by: "system", payload: { approved, who: "rule" } })
      engines.pop()!.dispose()
    }
  })
  it("an ask with no engine parks the step and keeps its responders for the tool door", async () => {
    const b = boot(sealed({ defaults: { rules: { [TARGET]: { decision: "ask", approver: ["operator://editor"] } } } }), { noEngine: true })
    const started = await startedBy(b)
    await until(() => b.runner.status(started.runId)?.awaitingApproval !== undefined, "parked")
    const approvalId = b.runner.status(started.runId)!.awaitingApproval!.approvalId
    await new Promise(res => setTimeout(res, 60))
    expect(await b.resolveAs("sess_other", { runId: started.runId, approvalId, approved: true })).toMatchObject({ error: "not_a_responder" })
  })
})

describe("a run with no launching session and a deny written for someone else", () => {
  const launch = (b: ReturnType<typeof boot>) => b.runner.startFromFile({ path: b.path, appRunId: "apprun_1" })
  it("a broad deny does not reject the step: the request opens for the owner alone", async () => {
    for (const block of [{ defaults: { "*": "deny" } }, { defaults: { rules: { "workflow:*": "deny" } } }, { defaults: { rules: { "workflow:*/signoff": "deny" } } }]) {
      const b = boot(sealed(block))
      const started = await launch(b)
      await until(() => b.cardOf() !== undefined, "the request")
      expect(b.runner.status(started.runId)?.status).toBe("awaiting-approval")
      // Nobody but the owner answers it: a delegate with a delegation is refused on the request.
      await expect(b.engine.decideByDelegate(b.cardOf()!.id, { operator: "operator:editor", sessionId: "sess_ed" }, "approve")).rejects.toThrow()
      await b.engine.decideByChannel(b.cardOf()!.id, "approve", WEB_CLICK_CHANNEL, OWNER)
      await until(() => b.runner.status(started.runId)?.status === "done", "run done")
      engines.pop()!.dispose()
    }
  })
  it("a deny that names the step, or workflow:<id>/*, rejects it", async () => {
    for (const target of [TARGET, "workflow:rules-wf/*"]) {
      const b = boot(sealed({ defaults: { rules: { [target]: "deny" } } }))
      const started = await launch(b)
      await until(() => b.runner.status(started.runId)?.status === "done", "run done")
      expect((await ledgered(b.ledger))[0]).toMatchObject({ payload: { approved: false, who: "rule" } })
      engines.pop()!.dispose()
    }
  })
})

describe("who an operator may claim to be", () => {
  it("a reserved who (rule, timeout, cancelled, delegated:…) is written as human", async () => {
    for (const who of ["rule", "timeout", "cancelled", "delegated:sess_x"]) {
      const b = boot(sealed({}))
      const started = await startedBy(b)
      await until(() => b.runner.status(started.runId)?.awaitingApproval !== undefined, "parked")
      const approvalId = b.runner.status(started.runId)!.awaitingApproval!.approvalId
      expect(await b.resolveAs(undefined, { runId: started.runId, approvalId, approved: true, who })).toMatchObject({ ok: true })
      expect((await ledgered(b.ledger))[0], who).toMatchObject({ by: "human", payload: { who: "human" } })
      engines.pop()!.dispose()
    }
  })
})
