/**
 * Who resets the count of reminders, through the real route: `agent_prompt` (MCP) on a real registry and a real bus, called by the
 * session's registered parent, by a session that is not its parent, and with no caller session (the operator).
 */
import { describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { registerAgentTools } from "../../../agent-tools.js"
import { runWithProof } from "../../../operator-proof/context.js"
import { createSessionEventBus } from "../../../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike } from "../../../sessions/sessions.js"
import { createRefusalReminder, watchForReminders } from "../index.js"

const idle = (): AgentSessionLike => ({ sessionId: "x", async *send() { yield { kind: "turn-end", reason: "completed" } }, async cancel() {}, async close() {} }) as never

async function callAs(registry: ReturnType<typeof createSessionsRegistry>, callerSessionId: string | undefined, target: string): Promise<void> {
  const server = new McpServer({ name: "s", version: "0.0.0" })
  registerAgentTools(server, { registry, ...(callerSessionId !== undefined ? { callerSessionId } : {}) } as never)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  const client = new Client({ name: "c", version: "0.0.0" })
  await client.connect(a)
  const call = () => client.callTool({ name: "agent_prompt", arguments: { sessionId: target, prompt: `hello from ${callerSessionId ?? "operator"}` } })
  // The operator connects with a proven request (CLI / MCP bridge), not anonymously.
  await (callerSessionId === undefined ? runWithProof({ current: () => ({ kind: "operator" as const }) }, call) : call())
}

describe("a prompt that resets the reminders in a row, by the real agent_prompt route", () => {
  it.each([
    ["the operator (no caller session)", undefined, true],
    ["the registered parent", "parent", true],
    ["a session that is not its parent", "other", false],
  ] as const)("%s", async (_label, who, resets) => {
    const bus = createSessionEventBus()
    const registry = createSessionsRegistry({ persist: false, sessionEvents: bus })
    const parent = registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: idle(), adapterSlug: "fake" })
    const other = registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: idle(), adapterSlug: "fake" })
    const child = registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: idle(), adapterSlug: "fake", parentSessionId: parent.id } as never)
    const sent: string[] = []
    const reminder = createRefusalReminder({
      registry: { get: (id: string) => registry.get(id), sendMessage: async (m: { text: string; id: string }) => (sent.push(m.text), { messageId: m.id, delivered: null, queued: false, urgencyApplied: "next-turn" }), listQueuedPrompts: () => [], promoteQueuedPrompt: () => ({ promoted: false, position: -1 }) } as never,
      log: () => {},
    })
    watchForReminders(bus, reminder)
    const round = async (): Promise<void> => {
      bus.emit({ type: "session:turn-start", sessionId: child.id, ts: new Date().toISOString() })
      reminder.note({ sessionId: child.id, harness: "opencode", toolCallId: `c${sent.length}${Math.random()}`, tool: "shell", reason: "refused", cause: "refused-by-rule" })
      bus.emit({ type: "session:turn-end", sessionId: child.id, awaitingInput: false, ts: new Date().toISOString(), reason: "cancelled" })
      await new Promise(r => setTimeout(r, 5))
    }
    await round(); await round(); await round()
    expect(sent).toHaveLength(2)
    await callAs(registry, who === "parent" ? parent.id : who === "other" ? other.id : undefined, child.id)
    await new Promise(r => setTimeout(r, 20))
    await round()
    expect(sent).toHaveLength(resets ? 3 : 2)
    registry.shutdown()
  })
})
