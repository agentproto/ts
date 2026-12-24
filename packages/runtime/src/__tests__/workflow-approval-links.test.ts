/**
 * Two `approval` steps parked at once (a `parallel` step) each keep their own entry: answering one never
 * answers, overwrites or hides the other. Without an `approvalId` the answer is ambiguous and is refused.
 */

import { describe, it, expect, vi, afterEach } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import type { RuntimeWorkflow } from "@agentproto/workflow-runtime"
import { createWorkflowRunner } from "../orchestration/workflow-runner.js"
import { createApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createLazyWorkflowRequests, createWorkflowRequests } from "../approvals/workflow-requests/requests.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import type { SessionsRegistry, SessionDescriptor } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import type { SessionEventBus, SessionEvent } from "../sessions/event-bus.js"

let bus: SessionEventBus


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

let tmpDir: string
afterEach(() => { if (tmpDir) rmSync(tmpDir, { recursive: true, force: true }) })

const approvalStep = (id: string) => ({
  kind: "approval" as const, id, prompt: () => `Approve ${id}?`, approvers: [] as string[],
  onApprove: [], onReject: [],
})

/** Two approval steps in parallel branches. */
const compileParallel = (handle: { id: string }): RuntimeWorkflow => ({
  id: handle.id,
  steps: [{ kind: "parallel", id: "fan", branches: [{ id: "a", steps: [approvalStep("first")] }, { id: "b", steps: [approvalStep("second")] }] }],
})

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 250 && !check(); i++) await new Promise(res => setTimeout(res, 20))
  if (!check()) throw new Error(`never: ${what}`)
}

function setup(compile: (handle: { id: string }) => RuntimeWorkflow = compileParallel, withEngine = false) {
  tmpDir = mkdtempSync(join(inRootTmpBase, ".workflow-approval-links-"))
  const path = join(tmpDir, "WORKFLOW.md")
  writeFileSync(path, "---\nname: Parallel\nid: parallel-wf\ndescription: Two approvals.\nversion: 0.1.0\ninputs: {}\noutputs: {}\nsteps:\n  - id: signoff\n    kind: approval\n    prompt: Approve?\n    approvers:\n      - role: maintainer\n    timeout_ms: 600000\n---\n", "utf8")
  bus = createSessionEventBus()
  const events: SessionEvent[] = []
  bus.onAny(ev => events.push(ev))
  const engine = createApprovalsEngine({
    homeDir: join(tmpDir, "approvals"),
    sessionEvents: bus,
    channels: [WEB_CLICK_CHANNEL, UI_CARD_CHANNEL],
    owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, actor) => actor === "owner" },
  })
  const requests = withEngine ? createWorkflowRequests({ engine }) : undefined
  const runner = createWorkflowRunner({ registry: makeMockRegistry(), sessionEvents: bus, resolveAgentAdapter: makeMockAdapter(), compileWorkflow: compile, ...(requests ? { approvalRequests: requests } : {}) })
  const requested = (): Array<{ approvalId: string; stepId: string }> =>
    events.flatMap(e => e.type === "workflow:approval-requested" ? [{ approvalId: e.approvalId, stepId: e.stepId }] : [])
  return { runner, path, requested, engine }
}

describe("parallel approval steps", () => {
  it("each parked step keeps its own entry and is answered by its own approvalId", async () => {
    const { runner, path, requested } = setup()
    const started = await runner.startFromFile({ path })
    await until(() => requested().length === 2, "two approvals requested")
    const [first, second] = requested()
    expect(first!.approvalId).not.toBe(second!.approvalId)

    // The second one is answered by id; the first stays parked.
    expect(runner.resolveApproval(started.runId, { approvalId: second!.approvalId, approved: true, who: "ann" })).toEqual({ ok: true })
    expect(runner.status(started.runId)?.status).toBe("awaiting-approval")
    expect(runner.status(started.runId)?.awaitingApproval?.approvalId).toBe(first!.approvalId)

    // A second answer to the same step is refused, and the first step is still answerable.
    expect(runner.resolveApproval(started.runId, { approvalId: second!.approvalId, approved: true, who: "ann" })).toMatchObject({ ok: false, error: "approval_id_mismatch" })
    expect(runner.resolveApproval(started.runId, { approvalId: first!.approvalId, approved: false, who: "bob" })).toEqual({ ok: true })
    await until(() => runner.status(started.runId)?.status === "done", "run done")
  })

  it("an answer without approvalId is refused while two are parked", async () => {
    const { runner, path, requested } = setup()
    const started = await runner.startFromFile({ path })
    await until(() => requested().length === 2, "two approvals requested")
    expect(runner.resolveApproval(started.runId, { approved: true, who: "ann" })).toMatchObject({ ok: false, error: "approval_id_required" })
    expect(runner.status(started.runId)?.status).toBe("awaiting-approval")
    for (const r of requested()) expect(runner.resolveApproval(started.runId, { approvalId: r.approvalId, approved: true, who: "ann" })).toEqual({ ok: true })
    await until(() => runner.status(started.runId)?.status === "done", "run done")
  })
})

const OWNER = { ipAddress: "127.0.0.1", userAgent: "test", actorId: "owner" }
const single = (handle: { id: string }): RuntimeWorkflow => ({ id: handle.id, steps: [approvalStep("signoff")] })
const cardOf = (engine: ReturnType<typeof setup>["engine"]) => engine.list().find(r => r.kind === "workflow-step")

describe("the request a parked step opens", () => {
  it("opens one request for the step, aimed at workflow:<workflow>/<step>, saying the run will not resume after a restart", async () => {
    const { runner, path, requested, engine } = setup(single, true)
    await runner.startFromFile({ path })
    await until(() => cardOf(engine) !== undefined, "the request")
    const card = cardOf(engine)!
    expect(requested()).toHaveLength(1)
    expect(card).toMatchObject({ status: "pending", target: "workflow:parallel-wf/signoff", control: "workflow", source: { type: "workflow", id: "parallel-wf", verified: true } })
    expect(JSON.stringify(card.preview)).toMatch(/not resume after a daemon restart/)
  })

  it("the owner decides the request: the run resumes once and the approval is used up", async () => {
    const { runner, path, engine } = setup(single, true)
    const started = await runner.startFromFile({ path })
    await until(() => cardOf(engine) !== undefined, "the request")
    const card = cardOf(engine)!
    await engine.decideByChannel(card.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => runner.status(started.runId)?.status === "done", "run done")
    await until(() => engine.get(card.id)?.status === "consumed", "the approval used")
    // The tool door finds nothing left to answer.
    expect(runner.resolveApproval(started.runId, { approved: true, who: "ann" })).toMatchObject({ ok: false, error: "not_awaiting_approval" })
  })

  it("the owner refuses on the request: the run takes the reject branch and nothing is consumed", async () => {
    const { runner, path, engine } = setup(single, true)
    const started = await runner.startFromFile({ path })
    await until(() => cardOf(engine) !== undefined, "the request")
    const card = cardOf(engine)!
    await engine.decideByChannel(card.id, "deny", WEB_CLICK_CHANNEL, OWNER)
    await until(() => runner.status(started.runId)?.status === "done", "run done")
    expect(engine.get(card.id)?.status).toBe("denied")
  })

  it("the tool door answers first: the request closes without effect and cannot be answered after", async () => {
    const { runner, path, requested, engine } = setup(single, true)
    const started = await runner.startFromFile({ path })
    await until(() => cardOf(engine) !== undefined, "the request")
    const card = cardOf(engine)!
    expect(runner.resolveApproval(started.runId, { approvalId: requested()[0]!.approvalId, approved: true, who: "ann" })).toEqual({ ok: true })
    await until(() => engine.get(card.id)?.status === "cancelled", "the request closed")
    await expect(engine.decideByChannel(card.id, "approve", WEB_CLICK_CHANNEL, OWNER)).rejects.toThrow()
    await until(() => runner.status(started.runId)?.status === "done", "run done")
  })

  it("a run cancelled while parked closes its request", async () => {
    const { runner, path, engine } = setup(single, true)
    const started = await runner.startFromFile({ path })
    await until(() => cardOf(engine) !== undefined, "the request")
    const card = cardOf(engine)!
    await runner.cancel(started.runId)
    await until(() => engine.get(card.id)?.status === "cancelled", "the request closed")
  })

  it("at start a request left by a daemon that stopped is closed as host-restart, never answered later", async () => {
    const { runner, path, engine } = setup(single, true)
    await runner.startFromFile({ path })
    await until(() => cardOf(engine) !== undefined, "the request")
    const card = cardOf(engine)!
    // A new daemon over the same approvals: its requests sweep what the old one left.
    const closed = await createWorkflowRequests({ engine }).sweepLeftovers()
    expect(closed).toBe(1)
    expect(engine.get(card.id)).toMatchObject({ status: "cancelled", cancelReason: "host-restart" })
  })
})

describe("a sub-workflow step", () => {
  it("opens its request under the child workflow, not the parent", async () => {
    const child: RuntimeWorkflow = { id: "child-wf", steps: [approvalStep("signoff")] }
    const { runner, path, engine } = setup(handle => ({ id: handle.id, steps: [approvalStep("signoff"), { kind: "subworkflow", id: "inner", workflow: child }] }), true)
    const started = await runner.startFromFile({ path })
    await until(() => cardOf(engine) !== undefined, "the parent request")
    expect(cardOf(engine)).toMatchObject({ target: "workflow:parallel-wf/signoff" })
    await engine.decideByChannel(cardOf(engine)!.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => engine.list().filter(r => r.kind === "workflow-step").length === 2, "the child request")
    expect(engine.list().map(r => r.target)).toContain("workflow:child-wf/signoff")
    for (const r of engine.list({ status: "pending" })) await engine.decideByChannel(r.id, "approve", WEB_CLICK_CHANNEL, OWNER)
    await until(() => runner.status(started.runId)?.status === "done", "run done")
  })
})

describe("requests built before the engine exists", () => {
  it("wait for the engine, then close what a stopped daemon left", async () => {
    const { runner, path, engine } = setup(single, true)
    await runner.startFromFile({ path })
    await until(() => cardOf(engine) !== undefined, "the request")
    const card = cardOf(engine)!
    let ready = false
    createLazyWorkflowRequests(() => {
      if (!ready) throw new ReferenceError("engine not composed yet")
      return engine
    })
    await new Promise(res => setTimeout(res, 60))
    expect(engine.get(card.id)?.status).toBe("pending")
    ready = true
    await until(() => engine.get(card.id)?.status === "cancelled", "the leftover closed")
    expect(engine.get(card.id)).toMatchObject({ cancelReason: "host-restart" })
  })
})
