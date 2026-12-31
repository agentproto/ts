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

  it("a predecessor carrying ONLY operatorLabel is cleared by the declared succession (#3648 review)", async () => {
    // `agent_set_operator_label` can put an operator label on a row whose
    // spawn `label` is absent or different. `findLiveLabelHolder` matches on
    // operatorLabel, so leaving it behind keeps the old row as a live
    // same-label holder for every later spawn.
    const { client, registry } = await setup()
    const first = parseToolJson(await client.callTool({
      name: "agent_start",
      arguments: { adapter: "mock", cwd: "/tmp", label: "spawn-label", prompt: "build it" },
    }))
    registry.setOperatorLabel(first.id, "recycled")
    expect(registry.get(first.id)?.operatorLabel).toBe("recycled")
    expect(registry.get(first.id)?.label).toBe("spawn-label")

    const second = parseToolJson(await client.callTool({
      name: "agent_start",
      arguments: {
        adapter: "mock", cwd: "/tmp", label: "recycled", prompt: "rebuild it",
        exclusiveLabel: true, succeeds: first.id, dedupe: false,
      },
    }))
    expect(second.id).not.toBe(first.id)
    // The half that made the old row a live same-label holder is gone.
    expect(registry.get(first.id)?.operatorLabel).toBeUndefined()
    expect(registry.get(second.id)?.label).toBe("recycled")
  })

  it("a STOPPED predecessor is still cleared by the declared succession (#3648 review)", async () => {
    // A stopped row is a normal `succeeds` target; the old HTTP path cleared
    // its operatorLabel unconditionally, and it must keep doing so.
    const { client, registry } = await setup()
    const first = parseToolJson(await client.callTool({
      name: "agent_start",
      arguments: { adapter: "mock", cwd: "/tmp", label: "recycled", prompt: "build it" },
    }))
    expect(registry.kill(first.id, "SIGKILL", "operator-stopped")).toBe(true)
    expect(registry.get(first.id)?.status).toBe("killed")

    const second = parseToolJson(await client.callTool({
      name: "agent_start",
      arguments: {
        adapter: "mock", cwd: "/tmp", label: "recycled", prompt: "later run",
        exclusiveLabel: true, succeeds: first.id, dedupe: false,
      },
    }))
    expect(second.id).not.toBe(first.id)
    expect(registry.get(first.id)?.label).toBeUndefined()
    expect(registry.get(first.id)?.operatorLabel).toBeUndefined()
  })
})
