/**
 * The SCOPED orchestrator gateway (`/mcp/orchestrator`) announces the daemon's
 * read-only tools with `readOnlyHint: true` too, like the main `/mcp` surface.
 */

import { describe, it, expect } from "vitest"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"

import { createOrchestratorMcpServerFactory, type OrchestratorScope } from "../orchestration/orchestrator-gateway.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createEventRing } from "../event-ring.js"

describe("scoped orchestrator gateway - read-only hints", () => {
  it("announces a state read as read-only and leaves a mutation unannotated", async () => {
    const sessionEvents = createSessionEventBus()
    const eventRing = createEventRing()
    eventRing.wire(sessionEvents)
    const registry = createSessionsRegistry({ sessionEvents, persist: false })
    const factory = createOrchestratorMcpServerFactory({ workspace: process.cwd(), registry, sessionEvents, eventRing })
    const scope: OrchestratorScope = {
      token: "tok",
      tools: new Set(["session_tree", "session_kill"]),
      ownerSessionId: "owner",
      depth: 0,
      maxDepth: 1,
      maxChildren: 1,
      role: "supervisor",
    }
    const server = await factory(scope)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    const client = new Client({ name: "test", version: "0.0.1" })
    await client.connect(clientTransport)
    try {
      const { tools } = await client.listTools()
      expect(tools.find(t => t.name === "session_tree")?.annotations?.readOnlyHint).toBe(true)
      const mutations = tools.filter(t => t.annotations?.readOnlyHint === true && !["session_tree", "session_usage", "session_context_status", "session_follows"].includes(t.name))
      expect(mutations.map(t => t.name)).toEqual([])
    } finally {
      await client.close()
      registry.shutdown()
    }
  })
})
