/** AIP-15 `on_reject` / `on_timeout` of a WORKFLOW.md approval, through the daemon's runner. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compileWorkflow } from "@agentproto/workflow-runtime"
import type { WorkflowRun } from "@agentproto/run"
import { createWorkflowRunner } from "../workflow-runner.js"
import { createApproveHook } from "../workflow-approvals/hook.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../../sessions/sessions.js"
import type { AgentAdapterResolver } from "../../http/http-server.js"

const registry = { spawn: vi.fn(), kill: vi.fn(), forget: vi.fn(), shutdown: vi.fn() } as unknown as SessionsRegistry

describe("WorkflowRunner approval decisions", () => {
  let dir: string
  let runner: ReturnType<typeof createWorkflowRunner>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "workflow-approval-decisions-"))
    runner = createWorkflowRunner({
      registry,
      sessionEvents: createSessionEventBus(),
      resolveAgentAdapter: vi.fn() as unknown as AgentAdapterResolver,
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: {}, candidates: [] }),
    })
  })
  afterEach(async () => {
    await runner.dispose?.()
    rmSync(dir, { recursive: true, force: true })
  })

  const start = (fields: string, steps?: string) => {
    const path = join(dir, "WORKFLOW.md")
    writeFileSync(path, `---
name: Two
id: two
description: Two approvals.
version: 0.1.0
inputs: {}
outputs: {}
steps:
${steps ?? `  - { id: first, kind: approval, prompt: "One?", approvers: [{ role: editor }], ${fields} }
  - { id: second, kind: approval, prompt: "Two?", approvers: [{ role: editor }] }`}
---
`)
    return runner.startFromFile({ path, ...(steps !== undefined ? { input: { items: [1, 2] } } : {}) })
  }
  const reach = (runId: string, status: string) =>
    vi.waitFor(() => {
      const run = runner.status(runId)
      expect(run?.status).toBe(status)
      return run!
    }, { timeout: 5_000, interval: 10 })
  const rows = (run: { stages: { steps: { label: string; status: string }[] }[] }) =>
    Object.fromEntries(run.stages.flatMap((s) => s.steps.map((r) => [r.label, r.status])))

  it("a rejection with on_reject: $end ends the run without asking the next approval", async () => {
    const { runId } = await start(`on_reject: { next: $end }`)
    await reach(runId, "awaiting-approval")
    expect(runner.resolveApproval(runId, { approved: false, who: "ada" })).toEqual({ ok: true })
    const run = await reach(runId, "done")
    expect(rows(run)).toEqual({ first: "done", second: "skipped" })
    expect(run.output).toEqual({ approved: false, who: "ada" })
  })

  it("on_timeout: cancel cancels the run", async () => {
    const { runId } = await start(`timeout_ms: 30, on_timeout: cancel`)
    const run = await reach(runId, "cancelled")
    expect(rows(run)).toEqual({ first: "cancelled", second: "skipped" })
    expect(run.awaitingApproval).toBeUndefined()
  })

  it("on_timeout: cancel cancels the run from a tolerant map that is its last step", async () => {
    const { runId } = await start("", `  - id: each
    kind: map
    over: $input.items
    onError: collect
    steps:
      - { id: first, kind: approval, prompt: "One?", approvers: [{ role: editor }], timeout_ms: 30, on_timeout: cancel }`)
    await reach(runId, "cancelled")
    // It stays so once the engine has unwound.
    await new Promise((r) => setTimeout(r, 50))
    expect(runner.status(runId)?.status).toBe("cancelled")
  })

  it("a cancel during a tolerant map that is the last step does not end as a success", async () => {
    const { runId } = await start("", `  - id: each
    kind: map
    over: $input.items
    onError: collect
    steps:
      - { id: first, kind: approval, prompt: "One?", approvers: [{ role: editor }] }`)
    await reach(runId, "awaiting-approval")
    runner.cancel(runId)
    await new Promise((r) => setTimeout(r, 50))
    expect(runner.status(runId)?.status).toBe("cancelled")
  })

  it("an unsupported value is refused before the run starts", async () => {
    await expect(start(`on_reject: { next: stop }`)).rejects.toThrow(/on_reject\.next targets 'stop'/)
  })
})

describe("WorkflowRunner, on_timeout: cancel beside an agent in the middle of its turn", () => {
  it("ends the agent's session and leaves one cancelled run, in memory, on disk and in the journal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "workflow-approval-cancel-"))
    const sessionEvents = createSessionEventBus()
    const sessions = createSessionsRegistry({ sessionEvents, persist: false })
    let turnStarted = false
    let closed = 0
    let endTurn = (): void => {}
    const turn = new Promise<void>((resolve) => { endTurn = resolve })
    const agentSession = {
      sessionId: "acp_test",
      // A turn that only ends when the session is stopped.
      async *send() { turnStarted = true; await turn },
      async cancel() { endTurn() },
      async close() { closed++; endTurn() },
    } as unknown as AgentSessionLike
    const persistPath = join(dir, "workflow-runs.json")
    const options = {
      registry: sessions,
      sessionEvents,
      resolveAgentAdapter: (async () => ({ startSession: async () => agentSession, commandPreview: "fake" })) as unknown as AgentAdapterResolver,
      compileWorkflow: (handle: Parameters<typeof compileWorkflow>[0]) => compileWorkflow(handle, { tools: {}, candidates: [] }),
      persist: true,
      persistPath,
      runsRoot: join(dir, "runs"),
    }
    const runner = createWorkflowRunner(options)
    try {
      const path = join(dir, "WORKFLOW.md")
      writeFileSync(path, `---
name: Beside
id: beside
description: An approval beside a working agent.
version: 0.1.0
inputs: {}
outputs: {}
steps:
  - id: both
    kind: parallel
    branches:
      - id: ask
        steps:
          - { id: ok, kind: approval, prompt: "Go?", approvers: [{ role: editor }], timeout_ms: 300, on_timeout: cancel }
      - id: work
        steps:
          - id: each
            kind: map
            over: $input.items
            onError: collect
            steps:
              - { id: write, kind: agent, adapter: mock, prompt: "Write it" }
---
`)
      const { runId } = await runner.startFromFile({ path, input: { items: [1] } })
      await vi.waitFor(() => expect(turnStarted).toBe(true), { timeout: 5_000, interval: 5 })
      expect(runner.status(runId)?.status).toBe("awaiting-approval")
      const sessionId = sessions.list()[0]!.id

      await vi.waitFor(() => expect(runner.status(runId)?.status).toBe("cancelled"), { timeout: 5_000, interval: 5 })
      await vi.waitFor(() => expect(closed).toBeGreaterThan(0), { timeout: 5_000, interval: 5 })
      expect(sessions.get(sessionId)).toMatchObject({ status: "killed", archived: true })

      await new Promise((r) => setTimeout(r, 50))
      expect(runner.status(runId)?.status).toBe("cancelled")
      const ends = (runner.events(runId) ?? []).map((e) => e.type).filter((t) => /^run\.(cancelled|succeeded|failed)$/.test(t))
      expect(ends).toEqual(["run.cancelled"])

      await runner.flush()
      const reloaded = createWorkflowRunner(options)
      expect(reloaded.status(runId)).toMatchObject({ status: "cancelled", endedAt: expect.any(String) })
      await reloaded.dispose?.()
    } finally {
      endTurn()
      await runner.dispose?.()
      sessions.shutdown()
      await sessions.settlePendingWrites()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("createApproveHook, on_timeout: cancel", () => {
  const park = (onTimeout?: "cancel") => {
    const abort = new AbortController()
    const state = {
      run: { runId: "r", workflowId: "w", status: "running", startedAt: "t", stages: [] } as unknown as WorkflowRun,
      cancelled: false,
      abort,
      agents: { releaseAll: vi.fn(async () => {}) },
      eventLog: { append: vi.fn() },
    }
    const persisted: string[] = []
    const persist = () => void persisted.push(state.run.status)
    const approve = createApproveHook({ state, signal: abort.signal, sessionEvents: createSessionEventBus(), persist, requester: { operator: true } })
    const answer = approve({ workflowId: "w", stepId: "s", prompt: "Go?", approvers: [], timeoutMs: 5, ...(onTimeout ? { onTimeout } : {}) })
    return { state, persisted, answer }
  }

  it("cancels as WorkflowRunner.cancel does: open sessions released, record saved, one event", async () => {
    const { state, persisted, answer } = park("cancel")
    expect(await answer).toEqual({ approved: false, who: "timeout" })
    expect(state.cancelled).toBe(true)
    expect(state.abort.signal.aborted).toBe(true)
    expect(state.agents.releaseAll).toHaveBeenCalledOnce()
    expect(state.run).toMatchObject({ status: "cancelled", endedAt: expect.any(String) })
    expect(persisted.at(-1)).toBe("cancelled")
    expect(state.eventLog.append.mock.calls).toEqual([[{ type: "run.cancelled", data: {} }]])
  })

  it("leaves the run alone when a timeout is only a rejection", async () => {
    const { state, answer } = park()
    expect(await answer).toEqual({ approved: false, who: "timeout" })
    expect(state.abort.signal.aborted).toBe(false)
    expect(state.agents.releaseAll).not.toHaveBeenCalled()
    expect(state.run.status).toBe("running")
  })
})
