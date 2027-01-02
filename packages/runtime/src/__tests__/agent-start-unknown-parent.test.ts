/**
 * An attested caller that passes a `parentSessionId` hint unknown to the
 * daemon registry must not be attached to that foreign id. The daemon keeps the
 * attested caller as parent and reports the ignored field.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerAgentTools } from "../agent-tools.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

const fakeSession = (): AgentSessionLike => ({
  sessionId: "adapter_unknown_parent_test",
  async *send() {},
  async cancel() {},
  async close() {},
})

function parseToolJson(result: unknown): any {
  if ((result as { isError?: boolean }).isError) throw new Error(JSON.stringify(result))
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return JSON.parse(text)
}

async function connect(
  registry: SessionsRegistry,
  opts: { callerSessionId?: string; noCallerIdentity?: "block" | "ask" | "accept"; spawn?: boolean } = {},
) {
  const startSession = vi.fn(async () => fakeSession())
  const resolveAgentAdapter: AgentAdapterResolver = async () => ({
    startSession: startSession as any,
    commandPreview: "mock-adapter",
  })
  const server = new McpServer({ name: "unknown-parent-server", version: "0.0.0" })
  registerAgentTools(server, {
    registry,
    ...(opts.spawn === false ? {} : { resolveAgentAdapter }),
    ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
    ...(opts.noCallerIdentity ? { noCallerIdentity: opts.noCallerIdentity } : {}),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "unknown-parent-client", version: "0.0.0" })
  await client.connect(clientTransport)
  const start = (args: Record<string, unknown>) =>
    client.callTool({ name: "agent_start", arguments: { adapter: "mock", cwd: "/tmp", ...args } })
  return { client, start, startSession }
}

let previousHome: string | undefined
let home: string

beforeEach(async () => {
  previousHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), "agp-agent-start-unknown-parent-"))
  process.env.HOME = home
})

afterEach(async () => {
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

describe("agent_start parentSessionId hint", () => {
  it("ignores an unknown hint for an attested caller and keeps the caller as parent", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const caller = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeSession(),
      adapterSlug: "mock",
    })
    const { start } = await connect(registry, { callerSessionId: caller.id })

    const body = parseToolJson(await start({ parentSessionId: "ses_harness_internal" }))
    const child = registry.get(body.id)!

    expect(child.parentSessionId).toBe(caller.id)
    expect(body.warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/ignored unknown parentSessionId.*ses_harness_internal/)]),
    )
  })

  it("keeps an existing parentSessionId hint (today's rules)", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const caller = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeSession(),
      adapterSlug: "mock",
    })
    const other = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeSession(),
      adapterSlug: "mock",
    })
    const { start } = await connect(registry, { callerSessionId: caller.id })

    const body = parseToolJson(await start({ parentSessionId: other.id }))
    const child = registry.get(body.id)!

    expect(child.parentSessionId).toBe(other.id)
    expect(body.warnings ?? []).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/ignored unknown parentSessionId/)]),
    )
  })

  it("does not treat a cc: reference as unknown", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const caller = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeSession(),
      adapterSlug: "mock",
    })
    const { start } = await connect(registry, { callerSessionId: caller.id })

    // A cc: reference is an external address, not a registry row. It must not be
    // ignored as "unknown" (the cc: declared-parent path relies on it).
    const body = parseToolJson(await start({ parentSessionId: "cc:abc123" }))
    const child = registry.get(body.id)!

    expect(child.parentSessionId).toBe("cc:abc123")
    expect(body.warnings ?? []).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/ignored unknown parentSessionId/)]),
    )
  })

  it("keeps today's behaviour for an operator call with an unknown parentSessionId", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const { start } = await connect(registry, {})

    const body = parseToolJson(await start({ parentSessionId: "ses_harness_internal" }))
    const child = registry.get(body.id)!

    // No attested caller: keep today's behaviour (the hint is used as-is).
    expect(child.parentSessionId).toBe("ses_harness_internal")
    expect(body.warnings ?? []).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/ignored unknown parentSessionId/)]),
    )
  })

  it("does not break a spawn that carries a remoteParent (separate field)", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const { spawnAgentSession } = await import("../spawn/session-spawn.js")
    const result = await spawnAgentSession(
      {
        registry,
        resolveAgentAdapter: async () => ({ startSession: (async () => fakeSession()) as any, commandPreview: "mock-adapter" }),
      },
      {
        adapter: "mock",
        cwd: "/tmp",
        remoteParent: { sessionId: "remote_sess_1", url: "https://example.test/mcp", token: "tok" },
      } as any,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.descriptor.remoteParent).toMatchObject({ sessionId: "remote_sess_1", url: "https://example.test/mcp" })
    expect(result.warnings ?? []).not.toEqual(expect.arrayContaining([expect.stringMatching(/ignored unknown parentSessionId/)]))
  })

  it("lets the attested caller stop the child after an unknown hint is ignored", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const caller = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: fakeSession(),
      adapterSlug: "mock",
    })
    const { start } = await connect(registry, { callerSessionId: caller.id })

    const body = parseToolJson(await start({ parentSessionId: "ses_harness_internal" }))
    const child = registry.get(body.id)!
    expect(child.parentSessionId).toBe(caller.id)

    const asCaller = await connect(registry, { callerSessionId: caller.id, spawn: false })
    const stop = (await asCaller.client.callTool({
      name: "agent_kill",
      arguments: { sessionId: child.id },
    })) as { isError?: boolean; content?: Array<{ type: string; text?: string }> }
    if (stop.isError) throw new Error(JSON.stringify(stop))
    expect(stop.isError).toBeFalsy()
    expect(registry.get(child.id)?.status).toBe("killed")
  })

  it("ignores an unknown attach.parent pin for an attested caller", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const caller = registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: fakeSession(), adapterSlug: "mock" })
    const { start } = await connect(registry, { callerSessionId: caller.id })

    const body = parseToolJson(await start({ attach: { parent: "ses_harness_internal" } }))
    const child = registry.get(body.id)!

    expect(child.parentSessionId).toBe(caller.id)
    expect(body.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/ignored unknown attach\.parent.*ses_harness_internal/)]))
  })

  it("root can stop two children that were spawned with an unknown parent hint", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const root = registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: fakeSession(), adapterSlug: "mock" })
    const asRoot = await connect(registry, { callerSessionId: root.id })

    const a = registry.get(parseToolJson(await asRoot.start({ parentSessionId: "ses_bad_1" })).id)!
    const b = registry.get(parseToolJson(await asRoot.start({ parentSessionId: "ses_bad_2" })).id)!
    expect(a.parentSessionId).toBe(root.id)
    expect(b.parentSessionId).toBe(root.id)

    for (const child of [a, b]) {
      const stop = await asRoot.client.callTool({ name: "agent_kill", arguments: { sessionId: child.id } }) as { isError?: boolean }
      expect(stop.isError).toBeFalsy()
      expect(registry.get(child.id)?.status).toBe("killed")
    }
  })

  it("fixes parentage two levels deep; grandparent can stop grandchild and the whole branch", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const root = registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: fakeSession(), adapterSlug: "mock" })
    const asRoot = await connect(registry, { callerSessionId: root.id })

    const childBody = parseToolJson(await asRoot.start({ parentSessionId: "ses_bad_child" }))
    const child = registry.get(childBody.id)!
    expect(child.parentSessionId).toBe(root.id)

    const asChild = await connect(registry, { callerSessionId: child.id })
    const grandBody = parseToolJson(await asChild.start({ parentSessionId: "ses_bad_grandchild" }))
    const grandchild = registry.get(grandBody.id)!
    expect(grandchild.parentSessionId).toBe(child.id)

    // Grandparent has the right to stop the grandchild (ancestor in the spawn tree).
    const stopGrandchild = await asRoot.client.callTool({ name: "agent_kill", arguments: { sessionId: grandchild.id } }) as { isError?: boolean }
    expect(stopGrandchild.isError).toBeFalsy()
    expect(registry.get(grandchild.id)?.status).toBe("killed")

    // Stopping the whole branch: stop each remaining session in the tree.
    const stopChild = await asRoot.client.callTool({ name: "agent_kill", arguments: { sessionId: child.id } }) as { isError?: boolean }
    expect(stopChild.isError).toBeFalsy()
    expect(registry.get(child.id)?.status).toBe("killed")
  })
})
