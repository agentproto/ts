/**
 * `resolveAgentRefsForWorkflow` resolves only the agents a workflow's own
 * steps reference, and finds the owning app by the WORKFLOW.md's path when
 * that path is known (falling back to the workflow-id lookup only for a
 * WORKFLOW.md outside the installed registry).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"
import { loadWorkflowHandle } from "@agentproto/workflow-loader"
import { registerAppTools, resolveAgentRefsForWorkflow } from "../apps/tools.js"
import { runOnPresentAgent, type PresentAgent, type PresentAgentDeps } from "../apps/present-agent.js"
import { createAppRegistry, type AppRegistry } from "../apps/registry.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"

function routableAgent(id: string, workflowIds: string[]) {
  return {
    agent: defineAgent({
      schema: "agent/v1",
      id,
      description: `${id} agent.`,
      model: "claude-sonnet-5",
      workflows: workflowIds.map(ref => ({ ref })),
    }),
    body: `You are ${id}.`,
  }
}

function unroutableAgent(id: string, workflowIds: string[]) {
  return {
    agent: defineAgent({
      schema: "agent/v1",
      id,
      description: `${id} agent.`,
      model: "some-provider/foo-1",
      workflows: workflowIds.map(ref => ({ ref })),
    }),
    body: `You are ${id}.`,
  }
}

function agentStep(id: string, ref: string) {
  return { id, kind: "agent" as const, agent: { ref }, prompt: "Do the thing." }
}

function fakeStartSession() {
  return async (_opts: Record<string, unknown>) => ({
    sessionId: "adapter_workflow_agent_refs_test",
    send: async function* () {},
    cancel: async () => {},
    close: async () => {},
  })
}

async function setup(appRegistry: AppRegistry, stateDir: string) {
  const sessionEvents = createSessionEventBus()
  const registry = createSessionsRegistry({ sessionEvents, persist: false })
  const startSession = fakeStartSession()
  const server = new McpServer({ name: "workflow-agent-refs-test-server", version: "0.0.0" })
  registerAppTools(server, {
    registry,
    listRegisteredToolIds: async () => ["known_tool"],
    appRegistry,
    resolveAgentAdapter: async (slug: string) =>
      slug === "mastra-agent" || slug === "claude-code"
        ? { startSession, commandPreview: "mock-adapter", agentManifestOption: "agent" }
        : null,
    persistPath: join(stateDir, "apps.json"),
    workspacesConfigPath: join(stateDir, "workspaces.json"),
    appsDir: join(stateDir, "apps"),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "workflow-agent-refs-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return { client }
}

async function install(client: Client, dir: string): Promise<any> {
  const res = (await client.callTool({ name: "app_install", arguments: { dir } })) as {
    isError?: boolean
    content?: Array<{ type: string; text?: string }>
  }
  if (res.isError === true) {
    throw new Error(res.content?.find(c => c.type === "text")?.text ?? "app_install failed")
  }
  const text = res.content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("app_install returned no text")
  return JSON.parse(text)
}

describe("resolveAgentRefsForWorkflow resolves only its own workflow's agents", () => {
  let dirA: string
  let dirB: string
  let dirTmp: string
  let stateDir: string
  let appRegistry: AppRegistry
  let client: Client

  beforeEach(async () => {
    dirA = await mkdtemp(join(tmpdir(), "workflow-agent-refs-a-"))
    dirB = await mkdtemp(join(tmpdir(), "workflow-agent-refs-b-"))
    dirTmp = await mkdtemp(join(tmpdir(), "workflow-agent-refs-tmp-"))
    stateDir = await mkdtemp(join(tmpdir(), "workflow-agent-refs-state-"))
    appRegistry = createAppRegistry({ persist: false })
    ;({ client } = await setup(appRegistry, stateDir))
  })

  afterEach(async () => {
    await rm(dirA, { recursive: true, force: true })
    await rm(dirB, { recursive: true, force: true })
    await rm(dirTmp, { recursive: true, force: true })
    await rm(stateDir, { recursive: true, force: true })
  })

  it("skips an agent the workflow never references even when it has no route", async () => {
    const app = defineApp({
      id: "@test/partial-refs",
      name: "Partial refs",
      agents: [routableAgent("worker", ["only-worker"]), unroutableAgent("broken", ["only-worker"])],
      workflows: [
        defineWorkflow({
          id: "only-worker",
          name: "Only worker",
          description: "Uses one of two agents.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [agentStep("s1", "worker")],
        }),
      ],
    })
    await app.emit(dirA)
    const installed = await install(client, dirA)
    const workflowPath = installed.workflows[0].path as string
    const handle = await loadWorkflowHandle(workflowPath)

    const refs = await resolveAgentRefsForWorkflow(appRegistry, handle.id, undefined, undefined, {
      workflowPath,
      steps: handle.steps,
    })
    expect(Object.keys(refs ?? {})).toEqual(["worker"])
    expect(refs?.worker?.adapter).toBe("claude-code")
  })

  it("a `model: auto` agent gets the same candidate from a workflow step as from app_run, profile included", async () => {
    const autoAgent = {
      agent: defineAgent({ schema: "agent/v1", id: "helper", description: "helper agent.", model: "auto", workflows: [{ ref: "auto-flow" }] }),
      body: "You are helper.",
    }
    const app = defineApp({
      id: "@test/auto-same",
      name: "Auto same",
      agents: [autoAgent],
      workflows: [
        defineWorkflow({
          id: "auto-flow",
          name: "Auto flow",
          description: "One agent that leaves its harness to the machine.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [agentStep("s1", "helper")],
        }),
      ],
    })
    await app.emit(dirA)
    const installed = await install(client, dirA)
    const workflowPath = installed.workflows[0].path as string
    const handle = await loadWorkflowHandle(workflowPath)
    const retry = { on: ["rate-limit"], maxRetries: 2 }
    // Claude Code is connected first but is not installed here; Codex is signed in through a profile, under a default preset.
    const machine: PresentAgentDeps = {
      listPresets: async () => [{ id: "mine", harnessSlug: "codex", isDefault: true, defaultModel: "gpt-5", turnRetry: retry } as never],
      listProfiles: async () => [{ id: "work", endpoint: "openai", method: "oauth-bearer", source: "codex", codexHome: "/somewhere/.codex" } as never],
      configuredHarnesses: async () => [],
      hasProviderKey: async () => false,
      discover: () => [{ endpoint: "anthropic", method: "oauth-bearer", origin: "claude-code", hint: "login" }],
    }
    const onlyCodex = async (slug: string) => (slug === "codex" ? { startSession: fakeStartSession(), commandPreview: "codex" } : null)

    let started: PresentAgent | undefined
    const run = await runOnPresentAgent("helper", onlyCodex as never, machine, async agent => {
      started = agent
      return { ok: true, sessionId: "sess_x" }
    })
    expect(run).toMatchObject({ ok: true, harness: "codex" })

    const refs = await resolveAgentRefsForWorkflow(appRegistry, handle.id, undefined, onlyCodex as never, { workflowPath, steps: handle.steps, presentAgents: machine })
    expect(refs?.helper).toMatchObject({
      adapter: started?.harness,
      access: started?.access,
      hostModel: started?.model,
      turnRetry: started?.turnRetry,
    })
    expect(refs?.helper?.access).toEqual({ profileRef: "work" })
    expect(refs?.helper?.turnRetry).toEqual(retry)

    // Claude Code installed but reading its model from the AGENT.md (which says auto) is skipped too, by both paths.
    const claudeReadsManifest = async (slug: string) =>
      slug === "claude-code"
        ? { startSession: fakeStartSession(), commandPreview: "claude", agentManifestOption: "agent" }
        : slug === "codex"
          ? { startSession: fakeStartSession(), commandPreview: "codex" }
          : null
    const skipping = { ...machine, discover: () => [{ endpoint: "anthropic", method: "oauth-bearer", origin: "claude-code", hint: "login" } as const, { endpoint: "openai", method: "oauth-bearer", origin: "codex", hint: "login" } as const], listPresets: async () => [], listProfiles: async () => [] }
    const second = await runOnPresentAgent("helper", claudeReadsManifest as never, skipping, async agent => ({ ok: true, sessionId: agent.harness }))
    expect(second).toMatchObject({ ok: true, harness: "codex" })
    expect((await resolveAgentRefsForWorkflow(appRegistry, handle.id, undefined, claudeReadsManifest as never, { workflowPath, steps: handle.steps, presentAgents: skipping }))?.helper?.adapter).toBe("codex")

    // Nothing usable: both paths say the same thing.
    const none = async () => null
    const failed = await runOnPresentAgent("helper", none as never, machine, async () => ({ ok: true, sessionId: "x" }))
    await expect(
      resolveAgentRefsForWorkflow(appRegistry, handle.id, undefined, none as never, { workflowPath, steps: handle.steps, presentAgents: machine }),
    ).rejects.toThrow(failed.ok ? "" : failed.error)
  })

  it("`model: auto` with only a connected harness runs on it and says so; nothing configured says what to set; an explicit harness is left alone", async () => {
    const agentOf = (id: string, metadata?: Record<string, string>) => ({
      agent: defineAgent({
        schema: "agent/v1", id, description: `${id} agent.`, model: "auto", workflows: [{ ref: "auto-flow" }],
        ...(metadata ? { metadata } : {}),
      }),
      body: `You are ${id}.`,
    })
    const app = defineApp({
      id: "@test/auto-connected",
      name: "Auto connected",
      agents: [agentOf("helper")],
      workflows: [
        defineWorkflow({ id: "auto-flow", name: "Auto flow", description: "One auto agent.", version: "0.1.0", inputs: {}, outputs: {}, steps: [agentStep("s1", "helper")] }),
      ],
    })
    await app.emit(dirA)
    const installed = await install(client, dirA)
    const workflowPath = installed.workflows[0].path as string
    const handle = await loadWorkflowHandle(workflowPath)
    const base: PresentAgentDeps = {
      listPresets: async () => [], listProfiles: async () => [], configuredHarnesses: async () => [], hasProviderKey: async () => false,
      discover: () => [{ endpoint: "anthropic", method: "oauth-bearer", origin: "claude-code", hint: "login" }],
    }
    const claudeOnly = async (slug: string) => (slug === "claude-code" ? { startSession: fakeStartSession(), commandPreview: "claude" } : null)
    const resolve = (adapterResolver: unknown, deps: PresentAgentDeps) =>
      resolveAgentRefsForWorkflow(appRegistry, handle.id, undefined, adapterResolver as never, { workflowPath, steps: handle.steps, presentAgents: deps })

    // No preset: the connected harness is the choice, and the run result carries why.
    const refs = await resolve(claudeOnly, base)
    expect(refs?.helper?.adapter).toBe("claude-code")
    expect(refs?.helper?.access).toBeUndefined()
    expect(refs?.helper?.warnings?.[0]).toMatch(/running on claude-code \(signed in to Claude Code\)/)
    // The login travels with the step, as `app_run` hands it to its spawn.
    expect(refs?.helper?.auth).toEqual({ mode: "subscription", source: "claude-code-oauth" })

    // A harness the user configured by hand still carries an (empty) auth, so the host resolves their configured credentials for the step.
    const configured = await resolve(claudeOnly, { ...base, discover: () => [], configuredHarnesses: async () => ["claude-code"] })
    expect(configured?.helper?.adapter).toBe("claude-code")
    expect(configured?.helper?.auth).toEqual({})

    // Nothing configured: the error names what to set up.
    await expect(resolve(claudeOnly, { ...base, discover: () => [] })).rejects.toThrow(/sign in to Claude Code.*codex login.*agentproto auth provider set/s)

    // A malformed harness is refused as `app_run` refuses it, never replaced by the machine's choice.
    const blankApp = defineApp({
      id: "@test/auto-blank",
      name: "Auto blank",
      agents: [agentOf("helper", { harness: "" })],
      workflows: [
        defineWorkflow({ id: "auto-flow", name: "Blank", description: "One agent with a blank harness.", version: "0.1.0", inputs: {}, outputs: {}, steps: [agentStep("s1", "helper")] }),
      ],
    })
    const dirC = await mkdtemp(join(tmpdir(), "workflow-agent-refs-blank-"))
    try {
      await blankApp.emit(dirC)
      const instC = await install(client, dirC)
      const pathC = instC.workflows[0].path as string
      const hC = await loadWorkflowHandle(pathC)
      await expect(
        resolveAgentRefsForWorkflow(appRegistry, hC.id, undefined, claudeOnly as never, { workflowPath: pathC, steps: hC.steps, presentAgents: base }),
      ).rejects.toThrow(/has no harness/)
    } finally {
      await rm(dirC, { recursive: true, force: true })
    }

    // An explicit harness keeps its behavior: no choice, no warning, the machine is not asked.
    const explicitApp = defineApp({
      id: "@test/auto-explicit",
      name: "Auto explicit",
      agents: [agentOf("helper", { harness: "codex" })],
      workflows: [
        defineWorkflow({ id: "auto-flow", name: "Explicit", description: "One pinned agent.", version: "0.1.0", inputs: {}, outputs: {}, steps: [agentStep("s1", "helper")] }),
      ],
    })
    const dirB = await mkdtemp(join(tmpdir(), "workflow-agent-refs-explicit-"))
    try {
      await explicitApp.emit(dirB)
      const inst = await install(client, dirB)
      const path = inst.workflows[0].path as string
      const h = await loadWorkflowHandle(path)
      const listPresets = vi.fn(async () => [])
      const pinned = await resolveAgentRefsForWorkflow(appRegistry, h.id, undefined, claudeOnly as never, {
        workflowPath: path, steps: h.steps, presentAgents: { ...base, listPresets },
      })
      expect(pinned?.helper?.adapter).toBe("codex")
      expect((pinned?.helper?.warnings ?? []).join(" ")).not.toContain("leaves its harness to this machine")
      expect(listPresets).not.toHaveBeenCalled()
    } finally {
      await rm(dirB, { recursive: true, force: true })
    }
  })

  it("finds the agent nested inside a map and then a parallel", async () => {
    const app = defineApp({
      id: "@test/nested-refs",
      name: "Nested refs",
      agents: [routableAgent("worker", ["nested"]), unroutableAgent("broken", ["nested"])],
      workflows: [
        defineWorkflow({
          id: "nested",
          name: "Nested",
          description: "An agent step nested under map then parallel.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [
            {
              id: "fan",
              kind: "map",
              over: "items",
              steps: [
                {
                  id: "par",
                  kind: "parallel",
                  branches: [
                    { id: "b1", steps: [agentStep("s1", "worker")] },
                    { id: "b2", steps: [{ id: "t", kind: "tool", tool: "known_tool" }] },
                  ],
                },
              ],
            },
          ],
        }),
      ],
    })
    await app.emit(dirA)
    const installed = await install(client, dirA)
    const workflowPath = installed.workflows[0].path as string
    const handle = await loadWorkflowHandle(workflowPath)

    const refs = await resolveAgentRefsForWorkflow(appRegistry, handle.id, undefined, undefined, {
      workflowPath,
      steps: handle.steps,
    })
    expect(Object.keys(refs ?? {})).toEqual(["worker"])
  })

  it("resolves against the app whose WORKFLOW.md path was given, not the first app with that workflow id", async () => {
    const appA = defineApp({
      id: "@test/app-a",
      name: "App A",
      agents: [routableAgent("agent-a", ["fl"])],
      workflows: [
        defineWorkflow({
          id: "fl",
          name: "Shared id A",
          description: "A.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [agentStep("s1", "agent-a")],
        }),
      ],
    })
    const appB = defineApp({
      id: "@test/app-b",
      name: "App B",
      agents: [routableAgent("agent-b", ["fl"])],
      workflows: [
        defineWorkflow({
          id: "fl",
          name: "Shared id B",
          description: "B.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [agentStep("s1", "agent-b")],
        }),
      ],
    })
    await appA.emit(dirA)
    await appB.emit(dirB)
    await install(client, dirA)
    const installedB = await install(client, dirB)
    const workflowPath = installedB.workflows[0].path as string
    const handle = await loadWorkflowHandle(workflowPath)
    expect(handle.id).toBe("fl")

    const refs = await resolveAgentRefsForWorkflow(appRegistry, handle.id, undefined, undefined, {
      workflowPath,
      steps: handle.steps,
    })
    expect(Object.keys(refs ?? {})).toEqual(["agent-b"])
  })

  it("falls back to the workflow-id lookup for a WORKFLOW.md outside the registry, and says so once", async () => {
    const installedApp = defineApp({
      id: "@test/installed-app",
      name: "Installed app",
      agents: [routableAgent("worker", ["orphan"])],
      workflows: [
        defineWorkflow({
          id: "orphan",
          name: "Orphan",
          description: "Not installed here.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [agentStep("s1", "worker")],
        }),
      ],
    })
    await installedApp.emit(dirA)
    await install(client, dirA)

    const tmpApp = defineApp({
      id: "@test/tmp-app",
      name: "Tmp app",
      agents: [routableAgent("worker", ["orphan"])],
      workflows: [
        defineWorkflow({
          id: "orphan",
          name: "Orphan",
          description: "A copy outside the registry.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [agentStep("s1", "worker")],
        }),
      ],
    })
    await tmpApp.emit(dirTmp)
    const tmpWorkflowPath = join(dirTmp, ".agentproto", "workflows", "orphan", "WORKFLOW.md")
    const handle = await loadWorkflowHandle(tmpWorkflowPath)

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const refs = await resolveAgentRefsForWorkflow(appRegistry, handle.id, undefined, undefined, {
        workflowPath: tmpWorkflowPath,
        steps: handle.steps,
      })
      expect(Object.keys(refs ?? {})).toEqual(["worker"])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[0]).toMatch(/belongs to no installed app dir/)
    } finally {
      warn.mockRestore()
    }
  })

  it("keeps resolving every agent when the workflow contains a subworkflow step", async () => {
    const app = defineApp({
      id: "@test/subworkflow-refs",
      name: "Subworkflow refs",
      agents: [routableAgent("one", ["with-sub"]), routableAgent("two", ["with-sub"])],
      workflows: [
        defineWorkflow({
          id: "with-sub",
          name: "With sub",
          description: "A subworkflow step plus an agent step.",
          version: "0.1.0",
          inputs: {},
          outputs: {},
          steps: [
            { id: "sub", kind: "subworkflow", workflow: "other" },
            agentStep("s1", "one"),
          ],
        }),
      ],
    })
    await app.emit(dirA)
    const installed = await install(client, dirA)
    const workflowPath = installed.workflows[0].path as string
    const handle = await loadWorkflowHandle(workflowPath)

    const refs = await resolveAgentRefsForWorkflow(appRegistry, handle.id, undefined, undefined, {
      workflowPath,
      steps: handle.steps,
    })
    expect(Object.keys(refs ?? {}).sort()).toEqual(["one", "two"])
  })

  it("an unusable `model: auto` agent no step is known to use does not fail the launch; the step that uses it does", async () => {
    const auto = (id: string) => ({
      agent: defineAgent({ schema: "agent/v1", id, description: `${id} agent.`, model: "auto", workflows: [{ ref: "with-sub" }] }),
      body: `You are ${id}.`,
    })
    const app = defineApp({
      id: "@test/subworkflow-auto",
      name: "Subworkflow auto",
      agents: [routableAgent("one", ["with-sub"]), auto("idle")],
      workflows: [
        defineWorkflow({
          id: "with-sub", name: "With sub", description: "A subworkflow step plus an agent step.", version: "0.1.0", inputs: {}, outputs: {},
          steps: [{ id: "sub", kind: "subworkflow", workflow: "other" }, agentStep("s1", "one")],
        }),
      ],
    })
    await app.emit(dirA)
    const installed = await install(client, dirA)
    const workflowPath = installed.workflows[0].path as string
    const handle = await loadWorkflowHandle(workflowPath)
    const nothing: PresentAgentDeps = {
      listPresets: async () => [], listProfiles: async () => [], configuredHarnesses: async () => [], hasProviderKey: async () => false, discover: () => [],
    }
    const refs = await resolveAgentRefsForWorkflow(appRegistry, handle.id, undefined, (async () => null) as never, { workflowPath, steps: handle.steps, presentAgents: nothing })
    expect(refs?.one?.adapter).toBe("claude-code")
    expect(refs?.idle?.unavailable).toMatch(/no coding agent here is installed/)
  })

  it("a default preset that names an access profile sends that profile (and its model and retry) with the step", async () => {
    const auto = {
      agent: defineAgent({ schema: "agent/v1", id: "helper", description: "helper agent.", model: "auto", workflows: [{ ref: "auto-flow" }] }),
      body: "You are helper.",
    }
    const app = defineApp({
      id: "@test/auto-preset-profile",
      name: "Auto preset profile",
      agents: [auto],
      workflows: [
        defineWorkflow({ id: "auto-flow", name: "Auto flow", description: "One auto agent.", version: "0.1.0", inputs: {}, outputs: {}, steps: [agentStep("s1", "helper")] }),
      ],
    })
    await app.emit(dirA)
    const installed = await install(client, dirA)
    const workflowPath = installed.workflows[0].path as string
    const handle = await loadWorkflowHandle(workflowPath)
    const retry = { on: ["rate-limit"] }
    const deps: PresentAgentDeps = {
      listPresets: async () => [{ id: "team", harnessSlug: "claude-code", isDefault: true, profileRef: "team-claude", defaultModel: "claude-sonnet-5-5", turnRetry: retry } as never],
      listProfiles: async () => [], configuredHarnesses: async () => [], hasProviderKey: async () => false, discover: () => [],
    }
    const claude = async (slug: string) => (slug === "claude-code" ? { startSession: fakeStartSession(), commandPreview: "claude" } : null)
    const refs = await resolveAgentRefsForWorkflow(appRegistry, handle.id, undefined, claude as never, { workflowPath, steps: handle.steps, presentAgents: deps })
    expect(refs?.helper).toMatchObject({ adapter: "claude-code", access: { profileRef: "team-claude" }, hostModel: "claude-sonnet-5-5", turnRetry: retry })
  })
})
