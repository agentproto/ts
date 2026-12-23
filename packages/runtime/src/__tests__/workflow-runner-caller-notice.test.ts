/**
 * The workflow outcome notice to the session that asked for the run: the
 * outcome (succeeded / failed) is `next-turn`, approval and input pauses stay
 * `fyi`, no caller means no notice, one outcome notice per run, and a
 * delivery failure never touches the run.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

import { createWorkflowRunner } from "../orchestration/workflow-runner.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { AgentSessionLike, SessionDescriptor, SessionsRegistry } from "../sessions/sessions.js"
import type { SessionMessage } from "../messaging/session-message.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

type Runner = ReturnType<typeof createWorkflowRunner>
const runners: Runner[] = []
const registries: SessionsRegistry[] = []

afterEach(async () => {
  for (const r of runners.splice(0)) await r.dispose()
  for (const r of registries.splice(0)) r.shutdown()
})

const adapter: AgentAdapterResolver = vi.fn(async () => ({
  startSession: async () => ({
    sessionId: "adapter",
    send: async function* () {},
    cancel: async () => {},
    close: async () => {},
  }),
  commandPreview: "mock-adapter",
}))

type Sender = SessionsRegistry["sendMessage"]

/**
 * A runner whose single step spawns a fake session. `outcome` decides how the
 * step ends: a turn end (success), a request for input (the default policy
 * fails the run), or never (the run stays running).
 */
function setup(outcome: "done" | "fail" | "hang", sendMessage: Sender) {
  const bus = createSessionEventBus()
  const desc = (id: string): SessionDescriptor => ({
    id,
    kind: "agent-cli",
    workspaceSlug: "test",
    command: "mock",
    pid: null,
    status: "running",
    startedAt: "t",
    ...(outcome === "fail" ? { awaitingInput: true } : {}),
  })
  const registry = createSessionsRegistry({ persist: false })
  registries.push(registry)
  vi.spyOn(registry, "spawnAgent").mockImplementation(() => desc("sess_step"))
  vi.spyOn(registry, "sendPrompt").mockImplementation(async (sessionId: string) => {
    if (outcome === "done") bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
    if (outcome === "fail") bus.emit({ type: "session:awaiting-input", sessionId, ts: "t" })
  })
  vi.spyOn(registry, "get").mockImplementation(id => (id === "sess_step" ? desc(id) : undefined))
  vi.spyOn(registry, "sendMessage").mockImplementation(sendMessage)
  const runner = createWorkflowRunner({
    registry,
    sessionEvents: bus,
    resolveAgentAdapter: adapter,
    persistPath: join(mkdtempSync(join(tmpdir(), "workflow-notice-")), "runs.json"),
  })
  runners.push(runner)
  return { runner, bus, registry }
}

const oneStep = [{ steps: [{ label: "step", adapter: "mock", prompt: "go" }] }]

/** Resolves with the n-th message once `sendMessage` has been called n times. */
function collector() {
  const messages: SessionMessage[] = []
  const waiters: Array<{ n: number; resolve: () => void }> = []
  const send: Sender = async (msg) => {
    messages.push(msg)
    for (const w of waiters.filter(x => messages.length >= x.n)) w.resolve()
    return { messageId: msg.id, delivered: null, queued: false, urgencyApplied: msg.urgency }
  }
  const reached = (n: number) => new Promise<void>(resolve => {
    if (messages.length >= n) resolve()
    else waiters.push({ n, resolve })
  })
  return { messages, send, reached }
}

/** A few macrotask hops: long enough for a stray second notice to show up. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0))
}

describe("workflow outcome notice to the caller", () => {
  it("raises a success to next-turn", async () => {
    const c = collector()
    const { runner } = setup("done", c.send)
    const run = await runner.start({ workflowId: "w", stages: oneStep, callerSessionId: "sess_caller" })
    await c.reached(1)
    expect(c.messages).toHaveLength(1)
    expect(c.messages[0]).toMatchObject({
      to: "sess_caller",
      kind: "notice",
      urgency: "next-turn",
      correlationId: `workflow:${run.runId}`,
      data: { runId: run.runId, milestone: "succeeded" },
    })
  })

  it("raises a failure to next-turn", async () => {
    const c = collector()
    const { runner } = setup("fail", c.send)
    const run = await runner.start({ workflowId: "w", stages: oneStep, callerSessionId: "sess_caller" })
    await c.reached(1)
    expect(c.messages[0]).toMatchObject({
      urgency: "next-turn",
      data: { runId: run.runId, milestone: "failed" },
    })
    expect(runner.status(run.runId)?.status).toBe("failed")
  })

  it("sends exactly one outcome notice per run", async () => {
    const c = collector()
    const { runner } = setup("done", c.send)
    await runner.start({ workflowId: "w", stages: oneStep, callerSessionId: "sess_caller" })
    await c.reached(1)
    await settle()
    expect(c.messages).toHaveLength(1)
  })

  it("keeps approval and input pauses at fyi", async () => {
    const c = collector()
    const { runner, bus } = setup("hang", c.send)
    const run = await runner.start({ workflowId: "w", stages: oneStep, callerSessionId: "sess_caller" })
    bus.emit({
      type: "workflow:approval-requested",
      runId: run.runId,
      approvalId: "appr_1",
      stepId: "step",
      prompt: "ship it?",
      approvers: [],
      requestedAt: "t",
      ts: "t",
    })
    bus.emit({ type: "workflow:suspended", runId: run.runId, stepId: "step", prompt: "which env?", ts: "t" })
    await c.reached(2)
    expect(c.messages.map(m => [m.data?.milestone, m.urgency])).toEqual([
      ["approval", "fyi"],
      ["input", "fyi"],
    ])
  })

  it("sends nothing when no session asked for the run", async () => {
    const c = collector()
    const { runner, registry } = setup("done", c.send)
    const run = await runner.start({ workflowId: "w", stages: oneStep })
    for (let i = 0; i < 200 && runner.status(run.runId)?.status === "running"; i++) await settle()
    expect(runner.status(run.runId)?.status).toBe("done")
    await settle()
    expect(registry.sendMessage).not.toHaveBeenCalled()
  })

  it("leaves the run's status alone when sendMessage rejects", async () => {
    const send = vi.fn<Sender>(async () => {
      throw new Error("caller is gone")
    })
    const { runner } = setup("done", send)
    const run = await runner.start({ workflowId: "w", stages: oneStep, callerSessionId: "sess_caller" })
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    await settle()
    expect(runner.status(run.runId)?.status).toBe("done")
  })

  it("tells the session that retries a run, not the original caller", async () => {
    const c = collector()
    const { runner } = setup("fail", c.send)
    const first = await runner.start({ workflowId: "w", stages: oneStep, callerSessionId: "sess_a" })
    await c.reached(1)
    const res = await runner.retry(first.runId, { callerSessionId: "sess_b" })
    expect(res.ok).toBe(true)
    await c.reached(2)
    await settle()
    expect(c.messages.map(m => m.to)).toEqual(["sess_a", "sess_b"])
    expect(res.ok && runner.status(res.run.runId)?.callerSessionId).toBe("sess_b")
  })

  it("keeps telling the original caller when a retry has no calling session", async () => {
    const c = collector()
    const { runner } = setup("fail", c.send)
    const first = await runner.start({ workflowId: "w", stages: oneStep, callerSessionId: "sess_a" })
    await c.reached(1)
    const res = await runner.retry(first.runId)
    expect(res.ok).toBe(true)
    await c.reached(2)
    await settle()
    expect(c.messages.map(m => m.to)).toEqual(["sess_a", "sess_a"])
  })

  it("starts a turn on an idle caller through the real sessions registry", async () => {
    const real = createSessionsRegistry({ persist: false })
    registries.push(real)
    const turns: string[] = []
    const callerAgent: AgentSessionLike = {
      sessionId: "caller-agent",
      async *send(message: unknown) {
        turns.push(JSON.stringify(message))
        yield { kind: "turn-end", reason: "completed" }
      },
      async cancel() {},
      async close() {},
    }
    const caller = real.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: callerAgent, adapterSlug: "fake" })
    expect(turns).toEqual([])

    const { runner } = setup("done", (msg, o) => real.sendMessage(msg, o))
    const run = await runner.start({ workflowId: "w", stages: oneStep, callerSessionId: caller.id })

    await vi.waitFor(() => expect(turns).toHaveLength(1))
    expect(turns[0]).toContain(`Workflow \\"w\\" (run ${run.runId}) succeeded.`)
  })
})
