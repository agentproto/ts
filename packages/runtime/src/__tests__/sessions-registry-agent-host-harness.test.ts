/**
 * `SessionsRegistryAgentHost.spawn` — AIP-15 P2 harness pinning.
 *
 * The host (non-sandbox) branch threads `harness.model`/`harness.effort`
 * straight onto `resolved.startSession()`'s own fields, folds `harness.skills`
 * into the adapter's declared `skills` option (same mechanism
 * `spawn-defaults.ts`'s `normalizeSkillsOption` uses for a full `agent_start`
 * spawn), and — since this simplified path never composes an
 * orchestrator/tool-policy surface for ANY step, harness or not — emits a
 * `session:harness-warning` event rather than silently pretending
 * `harness.role`/`harness.tools` took hold. The sandbox branch instead routes
 * `model`/`effort`/`role`/`skills` straight into `spawnAgentSession`'s own
 * top-level fields, which already resolve role and fold skills for real.
 */

import { describe, it, expect, vi } from "vitest"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent } from "../sessions/sessions.js"
import { createSessionEventBus, type SessionEvent } from "../sessions/event-bus.js"
import { SessionsRegistryAgentHost } from "../sessions/registry-agent-host.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import type { AdapterAuthDescriptor } from "../config/spawn-defaults.js"

const accessState = vi.hoisted(() => ({ result: undefined as unknown }))
vi.mock("../spawn/session-spawn.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../spawn/session-spawn.js")>()
  return {
    ...actual,
    resolveAccessProfileAuth: (input: Parameters<typeof actual.resolveAccessProfileAuth>[0]) =>
      accessState.result ?? actual.resolveAccessProfileAuth(input),
  }
})

function fakeAgentSession(): AgentSessionLike {
  return {
    sessionId: "acp_test",
    async *send(): AsyncIterable<AgentStreamEvent> {
      return
    },
    async cancel() {},
    async close() {},
  }
}

function makeFixture(
  declaredOptions?: readonly { id: string; type: "boolean" | "integer" | "string" | "enum" }[],
  authDescriptor?: AdapterAuthDescriptor,
) {
  const sessionEvents = createSessionEventBus()
  const registry = createSessionsRegistry({ sessionEvents, persist: false })
  const startSession = vi.fn(async (_opts: Record<string, unknown>) => fakeAgentSession())
  const resolveAgentAdapter: AgentAdapterResolver = vi.fn(async () => ({
    startSession,
    commandPreview: "mock-adapter",
    ...(declaredOptions ? { declaredOptions } : {}),
    ...(authDescriptor ? { authDescriptor } : {}),
  }))
  const events: SessionEvent[] = []
  sessionEvents.onAny((ev) => events.push(ev))
  return { registry, sessionEvents, resolveAgentAdapter, startSession, events }
}

describe("SessionsRegistryAgentHost.spawn — harness (host branch)", () => {
  it("threads harness.model and harness.effort onto resolved.startSession()", async () => {
    const { registry, sessionEvents, resolveAgentAdapter, startSession } = makeFixture()
    const host = new SessionsRegistryAgentHost(registry, sessionEvents, resolveAgentAdapter)

    await host.spawn("mock", {
      cwd: "/tmp",
      stepId: "s1",
      harness: { model: "opus", effort: "high" },
    })

    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: "opus", effort: "high" }),
    )
  })

  it("folds harness.skills into options.skills when the adapter declares a string skills option", async () => {
    const { registry, sessionEvents, resolveAgentAdapter, startSession } = makeFixture([
      { id: "skills", type: "string" },
    ])
    const host = new SessionsRegistryAgentHost(registry, sessionEvents, resolveAgentAdapter)

    await host.spawn("mock", {
      cwd: "/tmp",
      stepId: "s1",
      harness: { skills: ["review", "triage"] },
    })

    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({ options: { skills: "review,triage" } }),
    )
  })

  it("drops harness.skills silently when the adapter declares no skills option (documented no-op)", async () => {
    const { registry, sessionEvents, resolveAgentAdapter, startSession } = makeFixture([])
    const host = new SessionsRegistryAgentHost(registry, sessionEvents, resolveAgentAdapter)

    await host.spawn("mock", { cwd: "/tmp", stepId: "s1", harness: { skills: ["review"] } })

    const call = startSession.mock.calls[0]![0] as { options?: Record<string, unknown> }
    expect(call.options?.skills).toBeUndefined()
  })

  it("emits session:harness-warning (never silently ignores) when harness.tools is set", async () => {
    const { registry, sessionEvents, resolveAgentAdapter, events } = makeFixture()
    const host = new SessionsRegistryAgentHost(registry, sessionEvents, resolveAgentAdapter)

    const id = await host.spawn("mock", { cwd: "/tmp", stepId: "s1", harness: { tools: ["read"] } })

    const warning = events.find((e) => e.type === "session:harness-warning")
    expect(warning).toBeDefined()
    expect(warning).toMatchObject({ sessionId: id, label: "s1" })
    expect((warning as { warnings: string[] }).warnings.join(" ")).toMatch(/harness\.tools/)
  })

  it("emits session:harness-warning when harness.role is set — this path applies no role-based tool policy", async () => {
    const { registry, sessionEvents, resolveAgentAdapter, events } = makeFixture()
    const host = new SessionsRegistryAgentHost(registry, sessionEvents, resolveAgentAdapter)

    await host.spawn("mock", { cwd: "/tmp", stepId: "s1", harness: { role: "supervisor" } })

    const warning = events.find((e) => e.type === "session:harness-warning")
    expect(warning).toBeDefined()
    expect((warning as { warnings: string[] }).warnings.join(" ")).toMatch(/harness\.role/)
  })

  it("applies a route without an access profile to the spawn, not just the descriptor", async () => {
    const { registry, sessionEvents, resolveAgentAdapter, startSession } = makeFixture(undefined, {
      provider: "anthropic",
    })
    const host = new SessionsRegistryAgentHost(registry, sessionEvents, resolveAgentAdapter)

    const id = await host.spawn("mock", {
      cwd: "/tmp",
      stepId: "s1",
      route: "openrouter",
      harness: { model: "claude-sonnet-5-5" },
    })

    const call = startSession.mock.calls[0]![0] as {
      auth?: { baseUrl?: string; setEnv?: string; provider?: string }
    }
    expect(call.auth).toMatchObject({ baseUrl: "https://openrouter.ai/api" })
    expect(call.auth?.setEnv).toBeTruthy()
    expect(registry.get(id)?.route).toEqual({ gateway: "openrouter" })
  })

  it("fails loudly when a named access profile cannot be resolved", async () => {
    const { registry, sessionEvents, resolveAgentAdapter, startSession } = makeFixture(undefined, {
      provider: "anthropic",
    })
    const host = new SessionsRegistryAgentHost(registry, sessionEvents, resolveAgentAdapter)

    await expect(
      host.spawn("mock", {
        cwd: "/tmp",
        stepId: "s1",
        access: { profileRef: "definitely-missing-agent-step-profile" },
      }),
    ).rejects.toThrow(/access profile failed \(access_profile_not_found\)/)
    expect(startSession).not.toHaveBeenCalled()
  })

  it("reports a step's access profile that is not the login really billed", async () => {
    const { registry, sessionEvents, resolveAgentAdapter, events } = makeFixture()
    const host = new SessionsRegistryAgentHost(registry, sessionEvents, resolveAgentAdapter)
    accessState.result = {
      ok: true,
      warning: "billed elsewhere",
      accessProfileEcho: { profileRef: "p", endpoint: "openai", method: "oauth-bearer" },
    }
    try {
      await host.spawn("mock", { cwd: "/tmp", stepId: "s1", access: { profileRef: "p" } })
    } finally {
      accessState.result = undefined
    }
    expect(events.find(e => e.type === "session:harness-warning")).toMatchObject({ warnings: ["billed elsewhere"] })
  })

  it("emits no warning when harness carries only supported fields", async () => {
    const { registry, sessionEvents, resolveAgentAdapter, events } = makeFixture()
    const host = new SessionsRegistryAgentHost(registry, sessionEvents, resolveAgentAdapter)

    await host.spawn("mock", { cwd: "/tmp", stepId: "s1", harness: { model: "opus" } })

    expect(events.find((e) => e.type === "session:harness-warning")).toBeUndefined()
  })
})

describe("SessionsRegistryAgentHost.spawn — harness (sandbox branch)", () => {
  it("threads model/effort/role/skills into spawnAgentSession's own fields", async () => {
    const spawnAgentSessionMock = vi.fn(async () => ({
      ok: true as const,
      descriptor: {
        id: "sess_sandbox",
        kind: "agent-cli" as const,
        workspaceSlug: "test",
        command: "mock",
        pid: null,
        status: "running" as const,
        startedAt: new Date().toISOString(),
      },
    }))
    vi.doMock("../spawn/session-spawn.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../spawn/session-spawn.js")>()
      return { ...actual, spawnAgentSession: spawnAgentSessionMock }
    })
    vi.resetModules()
    const { SessionsRegistryAgentHost: MockedHost } = await import("../sessions/registry-agent-host.js")
    const { createSessionsRegistry: mockedCreateRegistry } = await import("../sessions/sessions.js")
    const { createSessionEventBus: mockedCreateBus } = await import("../sessions/event-bus.js")

    const sessionEvents = mockedCreateBus()
    const registry = mockedCreateRegistry({ sessionEvents, persist: false })
    const resolveAgentAdapter: AgentAdapterResolver = vi.fn(async () => ({
      startSession: vi.fn(async () => fakeAgentSession()),
    }))
    const resolveSandboxProvider = vi.fn()
    const host = new MockedHost(registry, sessionEvents, resolveAgentAdapter, { resolveSandboxProvider })

    await host.spawn("claude-sdk", {
      cwd: "/tmp",
      stepId: "s1",
      sandbox: "e2b",
      harness: { model: "opus", effort: "high", role: "executor", skills: ["review"] },
    })

    expect(spawnAgentSessionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        model: "opus",
        effort: "high",
        role: "executor",
        skills: ["review"],
      }),
    )
    vi.doUnmock("../spawn/session-spawn.js")
    vi.resetModules()
  })
})

describe("SessionsRegistryAgentHost.spawn — projected agent manifest (host branch)", () => {
  it("surfaces agentWarnings as a session:harness-warning", async () => {
    const { registry, sessionEvents, resolveAgentAdapter, events } = makeFixture()
    const host = new SessionsRegistryAgentHost(registry, sessionEvents, resolveAgentAdapter)

    await host.spawn("mock", { cwd: "/tmp", stepId: "s1", agentWarnings: ["agent \"scout\": no system-prompt channel"] })

    const warning = events.find((e) => e.type === "session:harness-warning")
    expect(warning && "warnings" in warning ? warning.warnings : []).toEqual(['agent "scout": no system-prompt channel'])
  })

  it("delivers harness.skills as session skills to an adapter with session-skill delivery", async () => {
    const sessionEvents = createSessionEventBus()
    const registry = createSessionsRegistry({ sessionEvents, persist: false })
    const startSession = vi.fn(async (_opts: Record<string, unknown>) => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = vi.fn(async () => ({
      startSession,
      commandPreview: "mock-opencode",
      deliversSessionSkills: true,
      declaredOptions: [],
    }))
    const events: SessionEvent[] = []
    sessionEvents.onAny((ev) => events.push(ev))
    const host = new SessionsRegistryAgentHost(registry, sessionEvents, resolveAgentAdapter, {
      loadImportedSkills: async () => ({
        version: 1,
        imports: [{ id: "trip-research", alias: "trip-research", sourcePath: "/src", sha: "x", addedAt: "t" }],
      }),
    })

    await host.spawn("opencode", { cwd: "/tmp", stepId: "s1", harness: { skills: ["trip-research", "unknown"] } })

    const call = startSession.mock.calls[0]![0] as { sessionSkills?: { alias: string }[] }
    expect(call.sessionSkills?.map((s) => s.alias)).toEqual(["trip-research"])
    const warnings = events.flatMap((e) => (e.type === "session:harness-warning" ? e.warnings : []))
    expect(warnings.join("\n")).toMatch(/skill "unknown" is not in the imported-skills registry/)
  })
})
