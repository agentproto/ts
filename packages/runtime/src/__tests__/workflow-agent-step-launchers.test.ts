/**
 * An agent step starts its session as the sessions behind the run would: it is refused what they are explicitly refused, and its
 * session carries their refusals (not their surface lists, which may be narrower on purpose). Made-up sessions and grants.
 */

import { describe, expect, it, vi } from "vitest"
import { compileWorkflow, runWorkflow } from "@agentproto/workflow-runtime"
import type { WorkflowHandle } from "@agentproto/workflow"
import type { RunLauncher } from "@agentproto/run"
import { toolDenyGrants } from "@agentproto/operator"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent } from "../sessions/sessions.js"
import { SessionsRegistryAgentHost } from "../sessions/registry-agent-host.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

const deny = (tool: string) => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${tool}` }] })
const grantOf = (tool: string) => toolDenyGrants([{ kind: "mcp", server: "agentproto", deny: [tool] }])
const OWN = deny("file_write")

function fakeSession(): AgentSessionLike {
  return { sessionId: "acp_test", async *send(): AsyncIterable<AgentStreamEvent> { return }, async cancel() {}, async close() {} }
}

async function runStep(launchers: RunLauncher[] | undefined, setup?: (registry: ReturnType<typeof createSessionsRegistry>) => RunLauncher[]) {
  const registry = createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
  launchers = setup?.(registry) ?? launchers
  const started = vi.fn()
  const resolveAgentAdapter: AgentAdapterResolver = vi.fn(async () => ({ startSession: vi.fn(async () => fakeSession()), commandPreview: "fake" }))
  const host = new SessionsRegistryAgentHost(registry, createSessionEventBus(), resolveAgentAdapter, {
    daemonMcpUrl: "http://127.0.0.1:1/mcp",
    run: { runId: "wfrun_1", workflowId: "wf", launchers },
    onSpawnStarted: started,
  })
  const spawned = vi.spyOn(registry, "spawnAgent")
  host.sendPromptAndWait = vi.fn(async () => {})
  const workflow = { id: "wf", name: "wf", steps: [{ id: "review", kind: "agent", agent: { ref: "@app/reviewer" }, prompt: "review it" }] } as unknown as WorkflowHandle
  const compiled = compileWorkflow(workflow, { tools: {}, candidates: [], agentRefs: { "@app/reviewer": { adapter: "claude-code", tools: ["file_read"] } } })
  try {
    await runWorkflow({ workflow: compiled, agents: host, input: {} })
    return { started, spawned: spawned.mock.results[0]?.value as { toolDenyGrants?: unknown[]; toolRestrictions?: unknown } | undefined, error: undefined as string | undefined }
  } catch (err) {
    return { started, spawned: undefined, error: err instanceof Error ? err.message : String(err) }
  } finally {
    registry.shutdown()
  }
}

describe("an agent step of a run a session started", () => {
  it("its session carries the explicit refusals of every session behind the run, once each, and not their surface lists", async () => {
    const { spawned } = await runStep([
      { sessionId: "sess_a", proved: true, denyGrants: [OWN, deny("branch_gc")] },
      { sessionId: "sess_b", proved: false, denyGrants: [OWN] },
    ])
    expect(spawned?.toolDenyGrants).toEqual([OWN, deny("branch_gc")])
    expect(spawned?.toolRestrictions).toEqual({ allowTools: ["file_read"] })
  })
  it("what a session behind the run is refused now counts, not only what it carried at launch", async () => {
    const { spawned } = await runStep(undefined, registry => {
      const live = registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: fakeSession(), adapterSlug: "mock", toolDenyGrants: grantOf("branch_gc") }).id
      return [{ sessionId: live, proved: false, denyGrants: [OWN] }]
    })
    expect(spawned?.toolDenyGrants).toEqual([OWN, deny("branch_gc")])
  })
  it("and a refusal of agent_start added since the launch stops the step", async () => {
    const { error } = await runStep(undefined, registry => {
      const live = registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: fakeSession(), adapterSlug: "mock", toolDenyGrants: grantOf("agent_start") }).id
      return [{ sessionId: live, proved: false }]
    })
    expect(error).toMatch(/agent_start/)
  })
  it("started under report, the session still keeps what the launchers inherited, inert until the setting is on, whatever became of the launcher", async () => {
    const { inheritedFor } = await import("../tools/inherit-deny.js")
    const { resetInheritDenyMode } = await import("../tools/inherit-deny.js")
    resetInheritDenyMode()
    const registry = createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
    const resolveAgentAdapter: AgentAdapterResolver = vi.fn(async () => ({ startSession: vi.fn(async () => fakeSession()), commandPreview: "fake" }))
    // the launcher is gone: its own refusal and what it inherited both travel in the run record
    const launchers: RunLauncher[] = [{ sessionId: "sess_gone", proved: false, denyGrants: [OWN], inheritedDenyGrants: [deny("branch_gc")] }]
    const host = new SessionsRegistryAgentHost(registry, createSessionEventBus(), resolveAgentAdapter, { daemonMcpUrl: "http://127.0.0.1:1/mcp", run: { runId: "wfrun_1", workflowId: "wf", launchers } })
    const spawned = vi.spyOn(registry, "spawnAgent")
    host.sendPromptAndWait = vi.fn(async () => {})
    const workflow = { id: "wf", name: "wf", steps: [{ id: "review", kind: "agent", agent: { ref: "@app/reviewer" }, prompt: "review it" }] } as unknown as WorkflowHandle
    const compiled = compileWorkflow(workflow, { tools: {}, candidates: [], agentRefs: { "@app/reviewer": { adapter: "claude-code", tools: ["file_read"] } } })
    try {
      await runWorkflow({ workflow: compiled, agents: host, input: {} })
      const d = spawned.mock.results[0]?.value as { id: string; toolDenyGrants?: unknown[]; inheritedToolDenyGrants?: unknown[] }
      // under report: only the launcher's own refusals bind the step's session; the inherited ones are kept, apart
      expect(d.toolDenyGrants).toEqual([OWN])
      expect(d.inheritedToolDenyGrants).toEqual([deny("branch_gc")])
      // the setting is turned on later: they apply
      expect(inheritedFor(registry, d.id, { mode: async () => "on" })?.grants()).toEqual([deny("branch_gc")])
    } finally {
      registry.shutdown()
    }
  })
  it("a run no session started changes nothing", async () => {
    const { spawned } = await runStep(undefined)
    expect(spawned && "toolDenyGrants" in spawned).toBe(false)
  })
  it("a refused step is not noted as started", async () => {
    const { started, error } = await runStep([{ sessionId: "sess_a", proved: true, denyGrants: [deny("agent_start")] }])
    expect(error).toMatch(/agent_start/)
    expect(started).not.toHaveBeenCalled()
    expect((await runStep(undefined)).started).toHaveBeenCalledTimes(1)
  })
  it("a session behind the run that is refused agent_start makes the step fail, naming the tool", async () => {
    const { error } = await runStep([{ sessionId: "sess_a", proved: true, denyGrants: [deny("agent_start")] }])
    expect(error).toMatch(/agent_start/)
    expect(error).toMatch(/sess_a/)
  })
})
