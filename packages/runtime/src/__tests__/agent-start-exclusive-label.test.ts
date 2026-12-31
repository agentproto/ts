/**
 * `agent_start`'s `exclusiveLabel` → `SpawnAgentSessionInput.exclusiveLabelOwner`
 * wiring (#3648).
 *
 * Two reviews on this PR found the hand-over dead because the field was set on
 * the MCP tool's input but never copied onto `SpawnContext`. A unit test on
 * the spawn core could not see that; this drives the real MCP tool over a
 * transport, so the whole chain — tool handler → spawn input → intake → the
 * supersession rule — is exercised. It asserts the OBSERVABLE outcome (the
 * holder loses its label) rather than the field, so it stays honest if the
 * plumbing is reshaped.
 */

import { describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerAgentTools } from "../agent-tools.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

function parseToolJson(result: unknown): any {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  try { return JSON.parse(text) } catch { throw new Error(`non-JSON tool text: ${text}`) }
  return JSON.parse(text)
}

const fakeAgentSession = (): AgentSessionLike => ({
  sessionId: "acp_exclusive_label",
  async *send() {},
  async cancel() {},
  async close() {},
})

async function setup() {
  const registry = createSessionsRegistry({ persist: false })
  const resolveAgentAdapter: AgentAdapterResolver = async () => ({
    startSession: (async () => fakeAgentSession()) as any,
    commandPreview: "mock-adapter",
  })
  const server = new McpServer({ name: "agent-start-exclusive-label-server", version: "0.0.0" })
  registerAgentTools(server, { registry, resolveAgentAdapter })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "agent-start-exclusive-label-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return { client, registry }
}

describe("agent_start — exclusiveLabel reaches the spawn core (#3648)", () => {
  it("an exclusiveLabel spawn resolves label_in_use onto the declared succeeds, and the label moves", async () => {
    const { client, registry } = await setup()

    // An ordinary spawn that carries the label without owning it exclusively.
    const first = parseToolJson(await client.callTool({
      name: "agent_start",
      arguments: { adapter: "mock", cwd: "/tmp", label: "recycled", prompt: "build it" },
    }))
    expect(typeof first.id).toBe("string")
    expect(registry.get(first.id)?.label).toBe("recycled")

    // The designed take-over for an existing holder: `exclusiveLabel` on an
    // operator root answers `label_in_use` and tells the caller to declare
    // `succeeds`. That is the path that moves the label off the holder.
    const second = parseToolJson(await client.callTool({
      name: "agent_start",
      arguments: {
        adapter: "mock", cwd: "/tmp", label: "recycled", prompt: "rebuild it",
        exclusiveLabel: true, succeeds: first.id, dedupe: false,
      },
    }))
    expect(typeof second.id).toBe("string")
    expect(second.id).not.toBe(first.id)

    // The hand-over happened: the demoted row no longer carries the label…
    expect(registry.get(first.id)?.label).toBeUndefined()
    // …without being stopped.
    expect(registry.get(first.id)?.status).toMatch(/running|starting/)
    expect(registry.get(first.id)?.endedReason).toBeUndefined()
    // …and the successor carries it.
    expect(registry.get(second.id)?.label).toBe("recycled")
    expect((second.warnings ?? []).some((w: string) => w.includes("superseded") && w.includes(first.id))).toBe(true)
  })
})
