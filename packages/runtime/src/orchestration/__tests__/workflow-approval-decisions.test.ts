/** AIP-15 `on_reject` / `on_timeout` of a WORKFLOW.md approval, through the daemon's runner. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compileWorkflow } from "@agentproto/workflow-runtime"
import { createWorkflowRunner } from "../workflow-runner.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import type { SessionsRegistry } from "../../sessions/sessions.js"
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

  const start = (fields: string) => {
    const path = join(dir, "WORKFLOW.md")
    writeFileSync(path, `---
name: Two
id: two
description: Two approvals.
version: 0.1.0
inputs: {}
outputs: {}
steps:
  - { id: first, kind: approval, prompt: "One?", approvers: [{ role: editor }], ${fields} }
  - { id: second, kind: approval, prompt: "Two?", approvers: [{ role: editor }] }
---
`)
    return runner.startFromFile({ path })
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

  it("an unsupported value is refused before the run starts", async () => {
    await expect(start(`on_reject: { next: stop }`)).rejects.toThrow(/on_reject\.next targets 'stop'/)
  })
})
