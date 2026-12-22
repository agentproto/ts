/**
 * `session_queue_list` (MCP) and `GET /sessions/:id/queue` (HTTP) expose the
 * full queued prompt text next to the short preview, so a client can reopen a
 * queued item for editing after a reload.
 */

import { describe, it, expect, vi } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { createMcpServer } from "@agentproto/mcp-server"
import { registerSessionTools } from "../session-tools.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import { startHttpServer, type AgentAdapterResolver } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

function parse(result: Awaited<ReturnType<Client["callTool"]>>): any {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return JSON.parse(text)
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

function noopConversations(): ConversationStore {
  return {
    async open() {},
    async appendTurn() {},
    async read() {
      return { meta: {} as never, turns: [] }
    },
    async list() {
      return []
    },
    pathFor: (id: string) => id,
  }
}

function noopHeartbeat(): HeartbeatRunner {
  return { start() {}, stop() {}, async fireNow() {} }
}

describe("queue listing — full prompt text", () => {
  it("returns the full text next to the preview through both the MCP tool and the HTTP route", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const agent: AgentSessionLike = {
      sessionId: "queue-full-text-session",
      async *send() {
        await new Promise(() => {})
      },
      async cancel() {},
      async close() {},
    }
    const desc = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: agent,
      adapterSlug: "fake",
    })
    const fullText =
      "Please rewrite the release notes.\n\n" +
      "Keep the migration notes intact and add the rollback steps.\n" +
      "detail ".repeat(20)
    const firstPromise = registry.sendPrompt(desc.id, "first")
    await Promise.resolve()
    await registry.enqueuePrompt(desc.id, fullText, { queue: true })
    void firstPromise.catch(() => undefined)

    const server = new McpServer({ name: "queue-full-text-test", version: "0.0.0" })
    registerSessionTools(server, { registry, workspace: process.cwd() })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "queue-full-text-test-client", version: "0.0.0" })
    await client.connect(clientTransport)

    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession: vi.fn(),
      commandPreview: "mock-adapter",
    })
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () =>
        (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      sessions: registry,
      resolveAgentAdapter,
      meta: { workspace: process.cwd(), registered: [] },
    })
    try {
      const toolResult = parse(
        await client.callTool({
          name: "session_queue_list",
          arguments: { sessionId: desc.id },
        }),
      )
      const toolItem = toolResult.queue[0] as { preview: string; text: string }
      expect(toolItem.preview).toBe(`${fullText.replace(/\s+/g, " ").trim().slice(0, 79)}…`)
      expect(toolItem.preview).not.toBe(fullText)
      expect(toolItem.text).toBe(fullText)

      const res = await fetch(`http://127.0.0.1:${port}/sessions/${desc.id}/queue`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        queue: Array<{ preview: string; text: string }>
      }
      expect(body.queue[0]?.preview).toBe(toolItem.preview)
      expect(body.queue[0]?.text).toBe(fullText)
    } finally {
      await client.close()
      await http.stop()
      registry.kill(desc.id)
      registry.shutdown()
    }
  })
})
