import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compileWorkflow } from "@agentproto/workflow-runtime"
import { createWorkflowRunner } from "../orchestration/workflow-runner.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import type { SessionsRegistry } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

// AIP-15 `kind: suspend`: the run resumes on an event matching `resume.on`,
// and `timeout_ms` / `on_timeout` bound the wait.

const registry = { spawn: vi.fn(), kill: vi.fn(), forget: vi.fn(), shutdown: vi.fn() } as unknown as SessionsRegistry
const adapter = vi.fn() as unknown as AgentAdapterResolver

describe("WorkflowRunner suspend step: resume.on matching and timeout", () => {
  let tmpDir: string
  let bus: SessionEventBus
  const runners: ReturnType<typeof createWorkflowRunner>[] = []

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "workflow-suspend-on-test-"))
    bus = createSessionEventBus()
  })
  afterEach(async () => {
    for (const r of runners.splice(0)) await r.dispose?.()
    rmSync(tmpDir, { recursive: true, force: true })
    vi.useRealTimers()
  })

  async function startSuspend(resume: string) {
    const runner = createWorkflowRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: adapter,
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: {}, candidates: [] }),
    })
    runners.push(runner)
    writeFileSync(
      join(tmpDir, "entry.mjs"),
      `export default {
        name: "Wait", id: "wait-wf", description: "Wait.", version: "0.1.0",
        inputs: {}, outputs: {},
        steps: [{ id: "wait", kind: "suspend", resume: ${resume} }],
      }`,
      "utf8",
    )
    const path = join(tmpDir, "WORKFLOW.md")
    writeFileSync(
      path,
      `---
name: Wait
id: wait-wf
description: Wait.
version: 0.1.0
entry: ./entry.mjs
inputs: {}
outputs: {}
steps:
  - id: wait
    kind: suspend
---
`,
      "utf8",
    )
    const run = await runner.startFromFile({ path })
    for (let i = 0; i < 200 && runner.status(run.runId)?.status !== "awaiting-input"; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    expect(runner.status(run.runId)?.status).toBe("awaiting-input")
    return { runner, runId: run.runId }
  }

  const settle = () => new Promise((r) => setTimeout(r, 30))

  it("a non-matching event does not resume the run; a matching one does", async () => {
    const { runner, runId } = await startSuspend(`{ on: ["session:exited"] }`)

    bus.emit({ type: "session:turn-end", sessionId: "s1", awaitingInput: false, ts: "t" })
    await settle()
    expect(runner.status(runId)?.status).toBe("awaiting-input")

    bus.emit({ type: "session:exited", sessionId: "s1", ts: "t" } as never)
    await settle()
    expect(runner.status(runId)?.status).toBe("done")
    expect(runner.status(runId)?.awaitingSuspend).toBeUndefined()
  })

  it("timeout_ms with on_timeout: fail fails the run once, and a later event is ignored", async () => {
    const { runner, runId } = await startSuspend(`{ on: ["session:exited"], timeout_ms: 60, on_timeout: "fail" }`)
    const resumed: string[] = []
    bus.on("workflow:suspend-resumed", (ev) => resumed.push(ev.runId))

    await new Promise((r) => setTimeout(r, 200))
    const run = runner.status(runId)
    expect(run?.status).toBe("failed")
    expect(run?.error).toMatch(/timed out/)
    expect(resumed).toEqual([runId])

    bus.emit({ type: "session:exited", sessionId: "s1", ts: "t" } as never)
    await settle()
    expect(resumed).toEqual([runId])
  })

  it("timeout_ms with a non-fail on_timeout continues the run", async () => {
    const { runner, runId } = await startSuspend(`{ on: ["session:exited"], timeout_ms: 60, on_timeout: "continue" }`)
    await new Promise((r) => setTimeout(r, 200))
    expect(runner.status(runId)?.status).toBe("done")
  })

  it("a matching event before the timeout cancels the timer", async () => {
    const { runner, runId } = await startSuspend(`{ on: ["session:exited"], timeout_ms: 150, on_timeout: "fail" }`)
    bus.emit({ type: "session:exited", sessionId: "s1", ts: "t" } as never)
    await new Promise((r) => setTimeout(r, 300))
    expect(runner.status(runId)?.status).toBe("done")
  })

  it("a suspend reloaded from the store with an expired deadline times out right away", async () => {
    const persistPath = join(tmpDir, "workflow-runs.json")
    const since = new Date(Date.now() - 10_000).toISOString()
    writeFileSync(
      persistPath,
      JSON.stringify([
        {
          runId: "wfrun_expired1",
          workflowId: "wait-wf",
          status: "awaiting-input",
          startedAt: since,
          stages: [{ index: 0, status: "running", steps: [{ index: 0, label: "wait", status: "running" }] }],
          result: { sessionIds: [] },
          awaitingSuspend: { stepId: "wait", on: ["session:exited"], since, timeoutMs: 1000, onTimeout: "fail" },
        },
      ]),
      "utf8",
    )
    const runner = createWorkflowRunner({ registry, sessionEvents: bus, resolveAgentAdapter: adapter, persistPath })
    runners.push(runner)
    for (let i = 0; i < 200 && runner.status("wfrun_expired1")?.status === "awaiting-input"; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    const run = runner.status("wfrun_expired1")
    expect(run?.status).toBe("failed")
    expect(run?.error).toMatch(/timed out/)
    expect(run?.awaitingSuspend).toBeUndefined()
  })
})
