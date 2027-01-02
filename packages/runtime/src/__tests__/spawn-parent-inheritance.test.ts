import { describe, expect, it, vi } from "vitest"

import { spawnAgentSession, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { cdContractLine } from "../agents-md.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

function fakeAgentSession() {
  return {
    sessionId: "acp_test",
    async *send() {},
    async cancel() {},
    async close() {},
  }
}

function makeResolver(startSession: (...args: any[]) => Promise<any>): AgentAdapterResolver {
  return async () => ({
    startSession: startSession as any,
    commandPreview: "mock-adapter",
  })
}

function baseDeps(overrides: Partial<SpawnAgentSessionDeps> = {}) {
  const registry = createSessionsRegistry({ persist: false })
  const startSession = vi.fn(async () => fakeAgentSession())
  const deps: SpawnAgentSessionDeps = {
    registry,
    resolveAgentAdapter: makeResolver(startSession),
    resolveAgentsMd: async () => ({ mode: "absent", contractLine: cdContractLine }),
    resolveWorkspaceRules: async () => ({}),
    ...overrides,
  }
  return { registry, deps, startSession }
}

describe("spawnAgentSession parent model/access inheritance", () => {
  it("inherits parent model and access when same harness and nothing specified", async () => {
    const { registry, deps } = baseDeps()
    const parent = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession() as any,
      adapterSlug: "opencode",
      harness: "opencode",
      model: "openai/gpt-5",
      accessProfile: { profileRef: "work/openai", endpoint: "https://api.openai.com", method: "api-key" },
    })

    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      autoParentSessionId: parent.id,
      callerSessionId: parent.id,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.descriptor.model).toBe("openai/gpt-5")
    expect(result.descriptor.accessProfile?.profileRef).toBe("work/openai")
  })

  it("keeps explicit caller model/access over parent", async () => {
    const { registry, deps } = baseDeps()
    const parent = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession() as any,
      adapterSlug: "opencode",
      harness: "opencode",
      model: "openai/gpt-5",
      accessProfile: { profileRef: "work/openai", endpoint: "https://api.openai.com", method: "api-key" },
    })

    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      model: "openai/gpt-4.1",
      access: { profileRef: "work/other" },
      autoParentSessionId: parent.id,
      callerSessionId: parent.id,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.descriptor.model).toBe("openai/gpt-4.1")
    // explicit access was requested; it should not be replaced by parent's
    expect(result.descriptor.accessProfile?.profileRef).not.toBe("work/openai")
  })

  it("does not inherit when harness differs", async () => {
    const { registry, deps } = baseDeps()
    const parent = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession() as any,
      adapterSlug: "claude-code",
      harness: "claude-code",
      model: "anthropic/claude-sonnet-4-5",
      accessProfile: { profileRef: "work/anthropic", endpoint: "https://api.anthropic.com", method: "api-key" },
    })

    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      autoParentSessionId: parent.id,
      callerSessionId: parent.id,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.descriptor.model).not.toBe("anthropic/claude-sonnet-4-5")
    expect(result.descriptor.accessProfile?.profileRef).not.toBe("work/anthropic")
  })

  it("does not inherit access the parent does not have", async () => {
    const { registry, deps } = baseDeps()
    const parent = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeAgentSession() as any,
      adapterSlug: "opencode",
      harness: "opencode",
      model: "openai/gpt-5",
      // no accessProfile
    })

    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      autoParentSessionId: parent.id,
      callerSessionId: parent.id,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.descriptor.model).toBe("openai/gpt-5")
    expect(result.descriptor.accessProfile).toBeUndefined()
  })
})
