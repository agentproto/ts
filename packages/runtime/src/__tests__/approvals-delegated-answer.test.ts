/**
 * An engine approval is decided by humans only (AIP-7: agents never decide).
 * `permissions_respond` and `workflow_escalation_resolve` (approval form)
 * never sign: an agent session with no delegation is refused, an orchestrator
 * answers inside its own subtree as a delegated answer, and the audit chain
 * holds that answer without a signature.
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { verifyChain } from "@agentproto/governance/hash-chain"

import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { answerAuthority, answerWho, ledgerActorOf } from "../approvals/delegated.js"
import { resolveApprovalsGovernanceConfig } from "../approvals/governance.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL, resetApprovalsRegistryForTests } from "../approvals/registry.js"
import { registerOrchestrationTools } from "../orchestration/orchestration-tools.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createEventRing } from "../event-ring.js"
import { ANTIGRAVITY_PROFILE_TOOLS, PROFILE_TOOLS } from "../tools/tool-profiles.js"
import type { SessionsRegistry } from "../sessions/sessions.js"
import type { WorkflowRunner } from "../orchestration/workflow-runner.js"

let home: string
let engine: ApprovalsEngine

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-delegated-"))
  engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: createSessionEventBus(),
    channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL],
    ticketChannel: UI_CARD_CHANNEL,
  })
})

afterEach(() => {
  omitLinks = false
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
  resetApprovalsRegistryForTests()
})

const auditLines = (): Array<Record<string, any>> => {
  const path = join(home, "audit", "audit-log.jsonl")
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l))
}

/** An orchestrator `orch` with a child `kid`, plus an unrelated session `other`. */
const tree = [
  { id: "orch", parentSessionId: undefined },
  { id: "kid", parentSessionId: "orch" },
  { id: "other", parentSessionId: undefined },
]

interface Caller {
  callerScope?: { ownerSessionId?: string }
  callerSessionId?: string
}

/** `runOwner: null` means the run has no owner session (no default substitutes for it). */
async function setup(caller: Caller, runOwner: string | null = "kid") {
  const respondPermission = vi.fn(async (id: string) => ({
    ok: true as const,
    permission: { id, sessionId: id === "perm_kid" ? "kid" : "other" },
    decision: "approve" as const,
  }))
  const registry = {
    get: () => undefined,
    list: () => tree,
    listPendingPermissions: () => [
      { id: "perm_kid", sessionId: "kid" },
      { id: "perm_other", sessionId: "other" },
    ],
    respondPermission,
  } as unknown as SessionsRegistry
  const resolveApproval = vi.fn(() => ({ ok: true as const }))
  const workflowRunner = {
    resolveApproval,
    resumeSuspend: vi.fn(),
    resolve: vi.fn(),
    status: vi.fn(() => ({ status: "awaiting-approval", ...(runOwner ? { callerSessionId: runOwner } : {}) })),
  } as unknown as WorkflowRunner
  const server = new McpServer({ name: "delegated-answer", version: "0.0.0" })
  registerOrchestrationTools(server, {
    registry,
    sessionEvents: createSessionEventBus(),
    eventRing: createEventRing(),
    workflowRunner,
    delegatedAnswers: omitLinks ? { approvals: engine } : { approvals: engine, linkedApprovalIds: () => linked },
    ...caller,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "delegated-answer-client", version: "0.0.0" })
  await client.connect(clientTransport)
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args })
    const text = (result.content as Array<{ text?: string }>)[0]?.text ?? "{}"
    return { isError: result.isError === true, body: JSON.parse(text) as Record<string, any> }
  }
  return { call, respondPermission, resolveApproval }
}

let linked: string[] = []
/** When true the tools get no `linkedApprovalIds`, as in production today. */
let omitLinks = false

const openApproval = () =>
  engine.request(
    { kind: "harness-tool:test/Bash", title: "Run a command", preview: {}, payload: { cmd: "ls" } },
    { sessionId: "kid" },
  )

describe("who may answer through a model-callable tool", () => {
  it("classifies the caller", () => {
    expect(answerAuthority({})).toEqual({ kind: "operator" })
    expect(answerAuthority({ callerSessionId: "s1" })).toEqual({ kind: "refused" })
    expect(answerAuthority({ callerScope: {} })).toEqual({ kind: "refused" })
    expect(answerAuthority({ callerScope: { ownerSessionId: "orch" }, callerSessionId: "orch" })).toEqual({
      kind: "delegate",
      sessionId: "orch",
    })
  })

  it("a session without delegation is refused, for both tools, and nothing is answered", async () => {
    linked = []
    const { call, respondPermission, resolveApproval } = await setup({ callerSessionId: "kid" })
    const perm = await call("permissions_respond", { id: "perm_kid", decision: "approve" })
    expect(perm.isError).toBe(true)
    expect(perm.body["error"]).toBe("not_delegated")
    const wf = await call("workflow_escalation_resolve", { runId: "wf_1", approvalId: "a1", approved: true })
    expect(wf.isError).toBe(true)
    expect(wf.body["error"]).toBe("not_delegated")
    expect(respondPermission).not.toHaveBeenCalled()
    expect(resolveApproval).not.toHaveBeenCalled()
    expect(auditLines()).toEqual([])
  })

  it("a scoped caller with no owner session is refused", async () => {
    linked = []
    const { call, respondPermission } = await setup({ callerScope: {} })
    const perm = await call("permissions_respond", { id: "perm_kid", decision: "approve" })
    expect(perm.body["error"]).toBe("not_delegated")
    expect(respondPermission).not.toHaveBeenCalled()
  })

  it("a delegated orchestrator answers inside its subtree and not outside it", async () => {
    linked = []
    const { call, respondPermission } = await setup({ callerScope: { ownerSessionId: "orch" }, callerSessionId: "orch" })
    const inside = await call("permissions_respond", { id: "perm_kid", decision: "approve" })
    expect(inside.isError).toBe(false)
    expect(inside.body["ok"]).toBe(true)
    expect(respondPermission).toHaveBeenCalledTimes(1)

    const outside = await call("permissions_respond", { id: "perm_other", decision: "approve" })
    expect(outside.isError).toBe(true)
    expect(outside.body["error"]).toBe("not_found")
    expect(respondPermission).toHaveBeenCalledTimes(1)
  })

  it("a delegated orchestrator resolves a workflow approval only for a run its subtree started", async () => {
    linked = []
    const caller = { callerScope: { ownerSessionId: "orch" }, callerSessionId: "orch" }
    const mine = await setup(caller, "kid")
    const ok = await mine.call("workflow_escalation_resolve", { runId: "wf_1", approvalId: "a1", approved: true })
    expect(ok.isError).toBe(false)
    expect(mine.resolveApproval).toHaveBeenCalledTimes(1)

    const foreign = await setup(caller, "other")
    const refused = await foreign.call("workflow_escalation_resolve", { runId: "wf_2", approvalId: "a2", approved: true })
    expect(refused.isError).toBe(true)
    expect(refused.body["error"]).toBe("run_not_found")
    expect(foreign.resolveApproval).not.toHaveBeenCalled()

    const noOwner = await setup(caller, null)
    const unowned = await noOwner.call("workflow_escalation_resolve", { runId: "wf_3", approvalId: "a3", approved: true })
    expect(unowned.body["error"]).toBe("run_not_found")
  })
})

describe("a delegated answer never signs an approval", () => {
  it("cancels the linked pending approval with reason delegated and names the delegate in the cancel audit event", async () => {
    const approval = openApproval()
    linked = [approval.id]
    const { call } = await setup({ callerScope: { ownerSessionId: "orch" }, callerSessionId: "orch" })
    const answered = await call("permissions_respond", { id: "perm_kid", decision: "approve" })
    expect(answered.isError).toBe(false)

    const record = engine.get(approval.id)
    expect(record?.status).toBe("cancelled")
    expect(record?.cancelReason).toBe("delegated")
    expect(record?.decision).toBeUndefined()
    // No signature file was written for this approval.
    expect(readdirSync(join(home, approval.id)).some(f => f.includes("signature"))).toBe(false)

    const line = auditLines().find(l => l["action"] === "approval.cancelled" && l["payload"]?.["reason"] === "delegated")
    expect(line).toBeDefined()
    expect(line?.["actorKind"]).toBe("agent")
    expect(line?.["actorId"]).toBe("orch")
    expect(line?.["payload"]).toMatchObject({
      approvalId: approval.id,
      reason: "delegated",
      delegatedBy: "orch",
      subject: { kind: "harness-permission", id: "perm_kid", sessionId: "kid" },
      outcome: "approve",
    })
    expect(auditLines().some(l => l["action"] === "approval.approved")).toBe(false)

    const config = resolveApprovalsGovernanceConfig(home)
    const log = readFileSync(join(home, "audit", "audit-log.jsonl"), "utf8")
    expect(verifyChain(log, { secret: config.hmacSecret, genesisSeed: config.genesisSeed }).ok).toBe(true)
  })

  it("a workflow approval answered by a delegate leaves the same audit event", async () => {
    linked = [openApproval().id]
    const { call } = await setup({ callerScope: { ownerSessionId: "orch" }, callerSessionId: "orch" })
    const answered = await call("workflow_escalation_resolve", { runId: "wf_1", approvalId: "a1", approved: false })
    expect(answered.isError).toBe(false)
    const line = auditLines().find(l => l["action"] === "approval.cancelled" && l["payload"]?.["reason"] === "delegated")
    expect(line?.["payload"]).toMatchObject({
      delegatedBy: "orch",
      subject: { kind: "workflow-approval", id: "a1", sessionId: "kid" },
      outcome: "deny",
    })
  })

  it("an approval a human already decided is left as it is", async () => {
    const approval = openApproval()
    await engine.decideByChannel(approval.id, "deny", WEB_CLICK_CHANNEL, { ipAddress: "9.9.9.9", userAgent: "vitest" })
    const result = await engine.recordDelegatedAnswer({
      delegateSessionId: "orch",
      subject: { kind: "harness-permission", id: "perm_kid" },
      outcome: "approve",
      approvalIds: [approval.id],
    })
    expect(result.cancelled).toEqual([])
    expect(engine.get(approval.id)?.status).toBe("denied")
  })

  it("no model-callable tool can decide an engine approval", async () => {
    // The engine's only decide entry is `decideByChannel`; the two answering
    // tools and the delegated path never call it.
    const approval = openApproval()
    linked = [approval.id]
    const spy = vi.spyOn(engine, "decideByChannel")
    const { call } = await setup({ callerScope: { ownerSessionId: "orch" }, callerSessionId: "orch" })
    await call("permissions_respond", { id: "perm_kid", decision: "approve" })
    await call("workflow_escalation_resolve", { runId: "wf_1", approvalId: "a1", approved: true })
    expect(spy).not.toHaveBeenCalled()
    expect(engine.get(approval.id)?.decision).toBeUndefined()
  })
})

describe("who is recorded for a workflow approval answer", () => {
  it("a delegate is always delegated:<session>, the operator keeps its own who", () => {
    expect(answerWho({ kind: "delegate", sessionId: "orch" }, "human")).toBe("delegated:orch")
    expect(answerWho({ kind: "delegate", sessionId: "orch" }, undefined)).toBe("delegated:orch")
    expect(answerWho({ kind: "operator" }, undefined)).toBe("human")
    expect(answerWho({ kind: "operator" }, "jeremy")).toBe("jeremy")
  })

  it("maps who to the app-ledger actor", () => {
    expect(ledgerActorOf("delegated:orch")).toBe("delegated")
    expect(ledgerActorOf("human")).toBe("human")
    expect(ledgerActorOf("jeremy")).toBe("human")
    expect(ledgerActorOf("timeout")).toBe("system")
    expect(ledgerActorOf("cancelled")).toBe("system")
  })

  it("the tool passes delegated:<session> to the runner even when the delegate claims human", async () => {
    linked = []
    const { call, resolveApproval } = await setup({ callerScope: { ownerSessionId: "orch" }, callerSessionId: "orch" })
    await call("workflow_escalation_resolve", { runId: "wf_1", approvalId: "a1", approved: true, who: "human" })
    expect(resolveApproval).toHaveBeenCalledWith("wf_1", { approvalId: "a1", approved: true, who: "delegated:orch" })
  })

  it("a delegate passing who: operator is still recorded as the delegate", async () => {
    linked = []
    const { call, resolveApproval } = await setup({ callerScope: { ownerSessionId: "orch" }, callerSessionId: "orch" })
    await call("workflow_escalation_resolve", { runId: "wf_1", approvalId: "a1", approved: true, who: "operator" })
    expect(resolveApproval).toHaveBeenCalledWith("wf_1", { approvalId: "a1", approved: true, who: "delegated:orch" })
  })

  it("the operator's own call stays human", async () => {
    linked = []
    const { call, resolveApproval } = await setup({})
    await call("workflow_escalation_resolve", { runId: "wf_1", approvalId: "a1", approved: true })
    expect(resolveApproval).toHaveBeenCalledWith("wf_1", { approvalId: "a1", approved: true, who: "human" })
  })
})

describe("delegated suspend and escalate forms", () => {
  async function setupForms(caller: Caller, runOwner: string | null = "kid") {
    const registry = {
      get: () => undefined,
      list: () => tree,
      listPendingPermissions: () => [],
      respondPermission: vi.fn(),
    } as unknown as SessionsRegistry
    const resolve = vi.fn(() => ({ ok: true as const }))
    const resumeSuspend = vi.fn(() => ({ ok: true as const }))
    const workflowRunner = {
      resolveApproval: vi.fn(() => ({ ok: true as const })),
      resumeSuspend,
      resolve,
      status: vi.fn(() => ({ status: "awaiting-input", awaitingSuspend: { stepId: "s" }, ...(runOwner ? { callerSessionId: runOwner } : {}) })),
    } as unknown as WorkflowRunner
    const server = new McpServer({ name: "delegated-answer", version: "0.0.0" })
    registerOrchestrationTools(server, {
      registry,
      sessionEvents: createSessionEventBus(),
      eventRing: createEventRing(),
      workflowRunner,
      delegatedAnswers: { approvals: engine, linkedApprovalIds: () => [] },
      ...caller,
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "delegated-answer-client", version: "0.0.0" })
    await client.connect(clientTransport)
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args })
      const text = (result.content as Array<{ text?: string }>)[0]?.text ?? "{}"
      return { isError: result.isError === true, body: JSON.parse(text) as Record<string, any> }
    }
    return { call, resolve, resumeSuspend }
  }

  it("refuses suspend and escalate when caller is not delegated", async () => {
    const { call, resumeSuspend, resolve } = await setupForms({ callerSessionId: "kid" })
    const s = await call("workflow_escalation_resolve", { runId: "wf_1", payload: { x: 1 } })
    expect(s.isError).toBe(true)
    expect(s.body["error"]).toBe("not_delegated")
    const e = await call("workflow_escalation_resolve", { runId: "wf_1", stageIndex: 0, stepIndex: 0, response: "ok" })
    expect(e.isError).toBe(true)
    expect(e.body["error"]).toBe("not_delegated")
    expect(resumeSuspend).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
  })

  it("refuses suspend and escalate outside delegate subtree (no state leak)", async () => {
    const { call, resumeSuspend, resolve } = await setupForms({ callerScope: { ownerSessionId: "orch" }, callerSessionId: "orch" }, "other")
    const s = await call("workflow_escalation_resolve", { runId: "wf_1", payload: { x: 1 } })
    expect(s.isError).toBe(true)
    expect(s.body["error"]).toBe("run_not_found")
    const e = await call("workflow_escalation_resolve", { runId: "wf_1", stageIndex: 0, stepIndex: 0, response: "ok" })
    expect(e.isError).toBe(true)
    expect(e.body["error"]).toBe("run_not_found")
    expect(resumeSuspend).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
  })

  it("allows delegated suspend/escalate in subtree and records delegated audit", async () => {
    const { call, resumeSuspend, resolve } = await setupForms({ callerScope: { ownerSessionId: "orch" }, callerSessionId: "orch" }, "kid")
    const s = await call("workflow_escalation_resolve", { runId: "wf_1", payload: { x: 1 } })
    expect(s.isError).toBe(false)
    expect(resumeSuspend).toHaveBeenCalledWith("wf_1", { payload: { x: 1 } })
    const e = await call("workflow_escalation_resolve", { runId: "wf_1", stageIndex: 0, stepIndex: 0, response: "ok" })
    expect(e.isError).toBe(false)
    expect(resolve).toHaveBeenCalledWith("wf_1", 0, 0, "ok")
    const delegated = auditLines().filter(l => l["action"] === "approval.delegated")
    expect(delegated.length).toBeGreaterThanOrEqual(2)
    expect(delegated.some(l => l?.["payload"]?.["subject"]?.["kind"] === "workflow-suspend")).toBe(true)
    expect(delegated.some(l => l?.["payload"]?.["subject"]?.["kind"] === "workflow-escalation")).toBe(true)
  })
})

describe("every delegated or operator answer leaves an audit line", () => {
  const lines = () => auditLines().filter(l => l["action"] === "approval.delegated")

  it("a delegate's answer with no linked approval (production today)", async () => {
    omitLinks = true
    const { call } = await setup({ callerScope: { ownerSessionId: "orch" }, callerSessionId: "orch" })
    expect((await call("permissions_respond", { id: "perm_kid", decision: "approve" })).isError).toBe(false)
    expect(lines()).toHaveLength(1)
    expect(lines()[0]).toMatchObject({
      actorKind: "agent",
      actorId: "orch",
      payload: {
        subject: { kind: "harness-permission", id: "perm_kid", sessionId: "kid" },
        delegate: "orch",
        scope: { kind: "subtree", root: "orch" },
        outcome: "approve",
        cancelledApprovalIds: [],
      },
    })
    expect(typeof lines()[0]?.["payload"]?.["at"]).toBe("string")
  })

  it("the operator's answer with no linked approval", async () => {
    omitLinks = true
    const { call } = await setup({})
    await call("workflow_escalation_resolve", { runId: "wf_1", approvalId: "a1", approved: true })
    expect(lines()).toHaveLength(1)
    expect(lines()[0]).toMatchObject({
      actorKind: "operator",
      payload: { delegate: "operator", scope: { kind: "operator" }, subject: { kind: "workflow-approval", id: "a1" }, cancelledApprovalIds: [] },
    })
  })

  it("a linked approval adds its cancel event and is listed on the line", async () => {
    const approval = openApproval()
    linked = [approval.id]
    const { call } = await setup({ callerScope: { ownerSessionId: "orch" }, callerSessionId: "orch" })
    await call("permissions_respond", { id: "perm_kid", decision: "approve" })
    expect(lines()[0]?.["payload"]).toMatchObject({ cancelledApprovalIds: [approval.id] })
    expect(auditLines().some(l => l["action"] === "approval.cancelled")).toBe(true)
  })
})

describe("an audit write that fails after the answer took effect", () => {
  it("still reports success, flags auditFailed and logs", async () => {
    linked = []
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(engine, "recordDelegatedAnswer").mockRejectedValue(new Error("disk full"))
    const caller = { callerScope: { ownerSessionId: "orch" }, callerSessionId: "orch" }
    const { call, respondPermission } = await setup(caller)
    const perm = await call("permissions_respond", { id: "perm_kid", decision: "approve" })
    expect(perm.isError).toBe(false)
    expect(perm.body).toMatchObject({ ok: true, auditFailed: true })
    expect(respondPermission).toHaveBeenCalledTimes(1)
    const wf = await call("workflow_escalation_resolve", { runId: "wf_1", approvalId: "a1", approved: true })
    expect(wf.isError).toBe(false)
    expect(wf.body).toMatchObject({ ok: true, auditFailed: true })
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })
})

describe("profiles", () => {
  it("keeps permissions_respond on the delegated orchestrator profile only", () => {
    expect(PROFILE_TOOLS.orchestrator).toContain("permissions_respond")
    expect(ANTIGRAVITY_PROFILE_TOOLS).not.toContain("permissions_respond")
  })
})
