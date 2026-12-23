/**
 * `commandSandboxWrites` — the launch-request choice that limits a confined
 * adapter's writes to its workspace. Declared on the agent_start schema,
 * refused (never ignored) where it cannot apply, echoed on the descriptor,
 * and carried across restart so the session can never lose it.
 */

import { describe, it, expect, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerAgentTools } from "../agent-tools.js"
import { restartAgentSession } from "../lifecycle/restart-core.js"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import { invalidSpawnHttpField } from "../http/http-spawn-args.js"
import { commandSandboxWritesProblem } from "../spawn/session-spawn/sandbox.js"
import { sandboxEcho, withSandboxEcho } from "../sessions/sandbox-echo.js"

function parseToolJson(result: unknown): any {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return JSON.parse(text)
}

let counter = 0
function mockSession(): AgentSessionLike {
  return {
    sessionId: `acp_writes_${counter++}`,
    async *send(): AsyncIterable<AgentStreamEvent> {
      return
    },
    async cancel() {},
    async close() {},
  }
}

async function setup(startSession: (...args: any[]) => Promise<AgentSessionLike>) {
  const registry = createSessionsRegistry({ persist: false })
  const resolveAgentAdapter: AgentAdapterResolver = async () => ({
    startSession: startSession as any,
    commandPreview: "mock-adapter",
    supportsCommandSandboxWrites: true,
  })
  const server = new McpServer({ name: "writes-server", version: "0.0.0" })
  registerAgentTools(server, { registry, resolveAgentAdapter })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "writes-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return { client, registry, resolveAgentAdapter }
}

describe("agent_start — commandSandboxWrites", () => {
  it("forwards the scope to startSession and echoes it on the returned descriptor", async () => {
    const startSession = vi.fn(async () => mockSession())
    const { client, registry } = await setup(startSession)
    try {
      const result = parseToolJson(
        await client.callTool({
          name: "agent_start",
          arguments: { adapter: "claude-code", cwd: "/tmp", commandSandbox: "workspace", commandSandboxWrites: "workspace", full: true },
        }),
      )
      expect(startSession).toHaveBeenCalledWith(
        expect.objectContaining({ commandSandbox: "workspace", commandSandboxWrites: "workspace" }),
      )
      expect(result.commandSandboxWrites).toBe("workspace")
      expect(registry.get(result.id)?.commandSandboxWrites).toBe("workspace")
    } finally {
      registry.shutdown()
    }
  })

  it("is refused with commandSandbox \"off\", and never reaches the adapter", async () => {
    const startSession = vi.fn(async () => mockSession())
    const { client, registry } = await setup(startSession)
    try {
      const res = (await client.callTool({
        name: "agent_start",
        arguments: { adapter: "claude-code", cwd: "/tmp", commandSandbox: "off", commandSandboxWrites: "workspace" },
      })) as { isError?: boolean }
      expect(res.isError).toBe(true)
      expect(startSession).not.toHaveBeenCalled()
    } finally {
      registry.shutdown()
    }
  })

  it("rejects an unknown value instead of ignoring it", async () => {
    const startSession = vi.fn(async () => mockSession())
    const { client, registry } = await setup(startSession)
    try {
      const res = (await client.callTool({
        name: "agent_start",
        arguments: { adapter: "claude-code", cwd: "/tmp", commandSandbox: "workspace", commandSandboxWrites: "everywhere" },
      })) as { isError?: boolean }
      expect(res.isError).toBe(true)
      expect(startSession).not.toHaveBeenCalled()
    } finally {
      registry.shutdown()
    }
  })

  it("is absent everywhere when not requested", async () => {
    const startSession = vi.fn(async (_o: Record<string, unknown>) => mockSession())
    const { client, registry } = await setup(startSession)
    try {
      const result = parseToolJson(
        await client.callTool({
          name: "agent_start",
          arguments: { adapter: "claude-code", cwd: "/tmp", commandSandbox: "workspace", full: true },
        }),
      )
      expect("commandSandboxWrites" in startSession.mock.calls[0]![0]).toBe(false)
      expect(result.commandSandboxWrites).toBeUndefined()
    } finally {
      registry.shutdown()
    }
  })
})

describe("an adapter that cannot apply the scope", () => {
  it("is refused before it starts, so no descriptor ever claims a scope it did not get", async () => {
    const startSession = vi.fn(async () => mockSession())
    const registry = createSessionsRegistry({ persist: false })
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession: startSession as any,
      commandPreview: "mock-adapter",
    })
    const server = new McpServer({ name: "writes-server-2", version: "0.0.0" })
    registerAgentTools(server, { registry, resolveAgentAdapter })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "writes-client-2", version: "0.0.0" })
    await client.connect(clientTransport)
    try {
      const res = (await client.callTool({
        name: "agent_start",
        arguments: { adapter: "claude-code", cwd: "/tmp", commandSandbox: "workspace", commandSandboxWrites: "workspace" },
      })) as { isError?: boolean }
      expect(res.isError).toBe(true)
      expect(startSession).not.toHaveBeenCalled()
    } finally {
      registry.shutdown()
    }
  })
})

describe("sandboxEcho / withSandboxEcho (restart, continuation and lazy-resume carriers)", () => {
  it("copies both fields when set, none otherwise", () => {
    expect(sandboxEcho({ commandSandbox: "strict", commandSandboxWrites: "workspace" })).toEqual({
      commandSandbox: "strict",
      commandSandboxWrites: "workspace",
    })
    expect(sandboxEcho({ commandSandbox: "strict" })).toEqual({ commandSandbox: "strict" })
    expect(sandboxEcho({})).toEqual({})
  })
  it("a lazy resume gets the scope with its mode, and the mode alone when the row had no scope", () => {
    expect(withSandboxEcho({ commandSandbox: "workspace", commandSandboxWrites: "workspace" }, { cwd: "/w" })).toEqual({
      cwd: "/w",
      commandSandbox: "workspace",
      commandSandboxWrites: "workspace",
    })
    expect(withSandboxEcho({ commandSandbox: "workspace" }, { cwd: "/w" })).toEqual({ cwd: "/w", commandSandbox: "workspace" })
    expect(withSandboxEcho({}, { cwd: "/w" })).toEqual({ cwd: "/w" })
  })
})

describe("commandSandboxWritesProblem", () => {
  it("accepts nothing, or workspace with a real mode / no explicit mode", () => {
    expect(commandSandboxWritesProblem({})).toBeUndefined()
    expect(commandSandboxWritesProblem({ commandSandboxWrites: "workspace", commandSandbox: "strict" })).toBeUndefined()
    expect(commandSandboxWritesProblem({ commandSandboxWrites: "workspace" })).toBeUndefined()
  })
  it("refuses off, sandbox, cloud and unknown values", () => {
    expect(commandSandboxWritesProblem({ commandSandboxWrites: "workspace", commandSandbox: "off" })).toMatch(/off/)
    expect(commandSandboxWritesProblem({ commandSandboxWrites: "workspace", sandbox: { provider: "x" } })).toMatch(/sandbox/)
    expect(commandSandboxWritesProblem({ commandSandboxWrites: "workspace", cloud: "acme" })).toMatch(/cloud/)
    expect(commandSandboxWritesProblem({ commandSandboxWrites: "all" })).toMatch(/must be "workspace"/)
  })
})

describe("HTTP spawn body", () => {
  it("400s an unknown commandSandboxWrites instead of dropping it", () => {
    expect(invalidSpawnHttpField({ commandSandboxWrites: "all" })?.error).toBe("invalid_command_sandbox")
    expect(invalidSpawnHttpField({ commandSandboxWrites: "workspace" })).toBeUndefined()
    expect(invalidSpawnHttpField({})).toBeUndefined()
  })
})

describe("restartAgentSession — the write scope survives restarts", () => {
  it("re-applies commandSandboxWrites with the mode it rode on, across consecutive restarts", async () => {
    const captured: Array<Record<string, unknown>> = []
    const resolver: AgentAdapterResolver = async () => ({
      startSession: async (o: Record<string, unknown>) => {
        captured.push({ commandSandbox: o.commandSandbox, commandSandboxWrites: o.commandSandboxWrites })
        return mockSession()
      },
      commandPreview: "mock-adapter",
    })
    const registry = createSessionsRegistry({ persist: false })
    try {
      const prev = registry.spawnAgent({
        workspaceSlug: "default",
        cwd: process.cwd(),
        agentSession: mockSession(),
        adapterSlug: "mock",
        commandSandbox: "workspace",
        commandSandboxWrites: "workspace",
      })
      expect(prev.commandSandboxWrites).toBe("workspace")
      const first = await restartAgentSession(registry, resolver, prev, { forceAgentResume: true })
      expect(captured[0]).toEqual({ commandSandbox: "workspace", commandSandboxWrites: "workspace" })
      expect(first.desc.commandSandboxWrites).toBe("workspace")
      const second = await restartAgentSession(registry, resolver, first.desc, { forceAgentResume: true })
      expect(captured[1]).toEqual({ commandSandbox: "workspace", commandSandboxWrites: "workspace" })
      expect(second.desc.commandSandboxWrites).toBe("workspace")
    } finally {
      registry.shutdown()
    }
  })

  it("adds nothing when the prior session had no scope", async () => {
    const captured: Array<Record<string, unknown>> = []
    const resolver: AgentAdapterResolver = async () => ({
      startSession: async (o: Record<string, unknown>) => {
        captured.push({ ...("commandSandboxWrites" in o ? { commandSandboxWrites: o.commandSandboxWrites } : {}) })
        return mockSession()
      },
      commandPreview: "mock-adapter",
    })
    const registry = createSessionsRegistry({ persist: false })
    try {
      const prev = registry.spawnAgent({
        workspaceSlug: "default",
        cwd: process.cwd(),
        agentSession: mockSession(),
        adapterSlug: "mock",
        commandSandbox: "workspace",
      })
      const restarted = await restartAgentSession(registry, resolver, prev, { forceAgentResume: true })
      expect(captured[0]).toEqual({})
      expect(restarted.desc.commandSandboxWrites).toBeUndefined()
    } finally {
      registry.shutdown()
    }
  })
})

describe("agent_start — commandSandboxUnreadable", () => {
  it("forwards the closed paths and echoes them on the descriptor", async () => {
    const startSession = vi.fn(async () => mockSession())
    const { client, registry } = await setup(startSession)
    try {
      const result = parseToolJson(
        await client.callTool({
          name: "agent_start",
          arguments: {
            adapter: "claude-code",
            cwd: "/tmp",
            commandSandbox: "workspace",
            commandSandboxUnreadable: ["~/Library/Keychains", "/opt/secret"],
            full: true,
          },
        }),
      )
      expect(startSession).toHaveBeenCalledWith(
        expect.objectContaining({ commandSandboxUnreadable: ["~/Library/Keychains", "/opt/secret"] }),
      )
      expect(result.commandSandboxUnreadable).toEqual(["~/Library/Keychains", "/opt/secret"])
    } finally {
      registry.shutdown()
    }
  })

  it("is refused with off, and rejected when a path is relative or the list empty", async () => {
    const startSession = vi.fn(async () => mockSession())
    const { client, registry } = await setup(startSession)
    try {
      for (const args of [
        { commandSandbox: "off", commandSandboxUnreadable: ["/opt/x"] },
        { commandSandbox: "workspace", commandSandboxUnreadable: ["relative/path"] },
        { commandSandbox: "workspace", commandSandboxUnreadable: [] },
      ]) {
        const res = (await client.callTool({
          name: "agent_start",
          arguments: { adapter: "claude-code", cwd: "/tmp", ...args },
        })) as { isError?: boolean }
        expect(res.isError).toBe(true)
      }
      expect(startSession).not.toHaveBeenCalled()
    } finally {
      registry.shutdown()
    }
  })

  it("absent everywhere when not requested", async () => {
    const startSession = vi.fn(async (_o: Record<string, unknown>) => mockSession())
    const { client, registry } = await setup(startSession)
    try {
      const result = parseToolJson(
        await client.callTool({
          name: "agent_start",
          arguments: { adapter: "claude-code", cwd: "/tmp", commandSandbox: "workspace", full: true },
        }),
      )
      expect("commandSandboxUnreadable" in startSession.mock.calls[0]![0]).toBe(false)
      expect(result.commandSandboxUnreadable).toBeUndefined()
    } finally {
      registry.shutdown()
    }
  })

  it("HTTP: a bad value is a 400, a good one passes; the problem helper refuses off/sandbox/cloud", () => {
    expect(invalidSpawnHttpField({ commandSandboxUnreadable: ["x"] })?.error).toBe("invalid_command_sandbox")
    expect(invalidSpawnHttpField({ commandSandboxUnreadable: ["/ok", "~/ok"] })).toBeUndefined()
    expect(commandSandboxWritesProblem({ commandSandboxUnreadable: ["/a"], commandSandbox: "off" })).toMatch(/off/)
    expect(commandSandboxWritesProblem({ commandSandboxUnreadable: ["/a"], cloud: "acme" })).toMatch(/cloud/)
    expect(commandSandboxWritesProblem({ commandSandboxUnreadable: ["a"] })).toMatch(/absolute/)
  })

  it("survives consecutive restarts", async () => {
    const captured: Array<Record<string, unknown>> = []
    const resolver: AgentAdapterResolver = async () => ({
      startSession: async (o: Record<string, unknown>) => {
        captured.push({ commandSandbox: o.commandSandbox, commandSandboxUnreadable: o.commandSandboxUnreadable })
        return mockSession()
      },
      commandPreview: "mock-adapter",
    })
    const registry = createSessionsRegistry({ persist: false })
    try {
      const prev = registry.spawnAgent({
        workspaceSlug: "default",
        cwd: process.cwd(),
        agentSession: mockSession(),
        adapterSlug: "mock",
        commandSandbox: "workspace",
        commandSandboxUnreadable: ["/opt/secret"],
      })
      const first = await restartAgentSession(registry, resolver, prev, { forceAgentResume: true })
      expect(captured[0]).toEqual({ commandSandbox: "workspace", commandSandboxUnreadable: ["/opt/secret"] })
      const second = await restartAgentSession(registry, resolver, first.desc, { forceAgentResume: true })
      expect(captured[1]).toEqual({ commandSandbox: "workspace", commandSandboxUnreadable: ["/opt/secret"] })
      expect(second.desc.commandSandboxUnreadable).toEqual(["/opt/secret"])
    } finally {
      registry.shutdown()
    }
  })

  it("lazy-resume carrier ALWAYS copies the mode, even when it is the only confinement field", () => {
    expect(withSandboxEcho({ commandSandbox: "strict" }, { cwd: "/w" })).toEqual({ cwd: "/w", commandSandbox: "strict" })
    expect(withSandboxEcho({ commandSandbox: "workspace" }, { cwd: "/w" })).toEqual({ cwd: "/w", commandSandbox: "workspace" })
  })

  it("the intake check mirrors the schema caps (64 entries, 4096 characters)", () => {
    const many = Array.from({ length: 65 }, (_, i) => `/p${i}`)
    expect(commandSandboxWritesProblem({ commandSandboxUnreadable: many })).toMatch(/1 to 64/)
    expect(commandSandboxWritesProblem({ commandSandboxUnreadable: ["/" + "a".repeat(4096)] })).toMatch(/4096/)
    expect(commandSandboxWritesProblem({ commandSandboxUnreadable: ["/" + "a".repeat(4095)] })).toBeUndefined()
    expect(commandSandboxWritesProblem({ commandSandboxUnreadable: ["/"] })).toMatch(/absolute paths/)
    expect(commandSandboxWritesProblem({ commandSandboxUnreadable: ["/a\0b"] })).toMatch(/absolute paths/)
    expect(commandSandboxWritesProblem({ commandSandboxUnreadable: Array.from({ length: 64 }, (_, i) => `/p${i}`) })).toBeUndefined()
  })

  it("lazy-resume carrier copies the closed paths with the mode", () => {
    expect(withSandboxEcho({ commandSandbox: "strict", commandSandboxUnreadable: ["/a"] }, { cwd: "/w" })).toEqual({
      cwd: "/w",
      commandSandbox: "strict",
      commandSandboxUnreadable: ["/a"],
    })
  })
})
