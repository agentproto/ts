/**
 * A run a daemon restart interrupted is resumed by `resumeOnRestart` with no session asking: it reads the sessions written with the
 * run, and what they are refused still applies to the step that runs again. Real runner on a temp dir, made-up sessions.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { compileWorkflow } from "@agentproto/workflow-runtime"
import { createWorkflowRunner, type WorkflowRun } from "../orchestration/workflow-runner.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import type { SessionsRegistry } from "../sessions/types.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import { createDaemonToolRegistry } from "../tools/workflow-tool-registry.js"
import { launcherRefusal } from "../tools/launcher-gate.js"

const DENY = (tool: string) => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${tool}` }] })
const AGENT_MANIFEST = "---\nname: Resume\nid: resume-agent\ndescription: A tool step, then an agent step.\nversion: 0.1.0\ninputs: {}\noutputs: {}\nsteps:\n  - id: s\n    kind: tool\n    tool: daemon_health\n  - id: review\n    kind: agent\n    agent: { ref: \"@app/reviewer\" }\n    prompt: review it\n---\n"
const MANIFEST = "---\nname: Resume\nid: resume-probe\ndescription: One tool step.\nversion: 0.1.0\ninputs: {}\noutputs: {}\nsteps:\n  - id: s\n    kind: tool\n    tool: daemon_health\n---\n"
const adapter = (async () => ({ startSession: async () => ({ sessionId: "a", send: async function* () {}, cancel: async () => {}, close: async () => {} }), commandPreview: "mock" })) as unknown as AgentAdapterResolver

describe("a run resumed at boot", () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "launchers-resume-")) })
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))

  const registryOf = (present: Record<string, { toolDenyGrants?: unknown[] }>): SessionsRegistry =>
    ({ get: (id: string) => present[id] }) as unknown as SessionsRegistry

  const runnerOver = (sessions: SessionsRegistry, dispatch: () => Promise<unknown>, seen: Array<readonly string[] | undefined>, extra: Record<string, unknown> = {}) =>
    createWorkflowRunner({
      registry: sessions,
      sessionEvents: createSessionEventBus(),
      resolveAgentAdapter: adapter,
      persist: true,
      persistPath: join(dir, "runs.json"),
      runsRoot: join(dir, "runs"),
      compileWorkflow: (handle, _path, launchers) => {
        seen.push(launchers?.map(l => l.sessionId))
        const reg = createDaemonToolRegistry(
          handle,
          async () => ({ content: [{ type: "text", text: JSON.stringify(await dispatch()) }] }),
          (tool, args) => launcherRefusal({ tool, args, launchers, sessions }),
          launchers,
        )
        return { ...compileWorkflow(handle, { ...reg, agentRefs: { "@app/reviewer": { adapter: "claude-code", tools: ["file_read"] } } }), resumeOnRestart: true }
      },
      ...extra,
    })

  it("reads the written sessions, with no session asking, and applies what they are refused now", async () => {
    const path = join(dir, "WORKFLOW.md")
    writeFileSync(path, MANIFEST, "utf8")
    const first: Array<readonly string[] | undefined> = []
    let reached = false
    const a = runnerOver(registryOf({ sess_s: {} }), async () => { reached = true; await new Promise(() => {}) }, first)
    const original = await a.startFromFile({ path, input: {}, callerSessionId: "sess_s" })
    for (let i = 0; i < 200 && !reached; i++) await new Promise(r => setTimeout(r, 5))
    expect(reached).toBe(true)
    await a.flush()
    await a.dispose()
    expect(first).toEqual([["sess_s"]])

    // the daemon is back: the session now carries a refusal of the tool, and nobody asks for the resume
    const second: Array<readonly string[] | undefined> = []
    let ran = false
    const b = runnerOver(registryOf({ sess_s: { toolDenyGrants: [DENY("daemon_health")] } }), async () => { ran = true; return {} }, second, { resumeInterruptedDelayMs: 0 })
    let resumed: WorkflowRun | undefined
    for (let i = 0; i < 300 && resumed === undefined; i++) {
      resumed = b.list().find(r => r.retryOf === original.runId)
      if (!resumed) await new Promise(r => setTimeout(r, 10))
    }
    expect(resumed).toBeDefined()
    let end = b.status(resumed!.runId)
    for (let i = 0; i < 300 && end && end.status === "running"; i++) { await new Promise(r => setTimeout(r, 10)); end = b.status(resumed!.runId) }
    expect(second).toEqual([["sess_s"]])
    expect(end?.status).toBe("failed")
    expect(end?.error).toContain("daemon_health")
    expect(ran).toBe(false)
    expect(end?.launchers?.map(l => l.sessionId)).toEqual(["sess_s"])
    await b.flush()
    await b.dispose()
  })
  it("an agent step of a resumed run is refused what a session behind the run has been refused since", async () => {
    const path = join(dir, "WORKFLOW.md")
    writeFileSync(path, AGENT_MANIFEST, "utf8")
    let reached = false
    const a = runnerOver(registryOf({ sess_s: {} }), async () => { reached = true; await new Promise(() => {}) }, [])
    const original = await a.startFromFile({ path, input: {}, callerSessionId: "sess_s" })
    for (let i = 0; i < 200 && !reached; i++) await new Promise(r => setTimeout(r, 5))
    await a.flush()
    await a.dispose()

    // after the restart the session is refused agent_start; the copy taken at launch had no such refusal
    const b = runnerOver(registryOf({ sess_s: { toolDenyGrants: [DENY("agent_start")] } }), async () => ({}), [], { resumeInterruptedDelayMs: 0 })
    let resumed: WorkflowRun | undefined
    for (let i = 0; i < 300 && resumed === undefined; i++) {
      resumed = b.list().find(r => r.retryOf === original.runId)
      if (!resumed) await new Promise(r => setTimeout(r, 10))
    }
    expect(resumed).toBeDefined()
    let end = b.status(resumed!.runId)
    for (let i = 0; i < 300 && end && end.status === "running"; i++) { await new Promise(r => setTimeout(r, 10)); end = b.status(resumed!.runId) }
    expect(end?.status).toBe("failed")
    expect(end?.error).toMatch(/agent_start/)
    expect(end?.error).toMatch(/sess_s/)
    await b.flush()
    await b.dispose()
  })
})
