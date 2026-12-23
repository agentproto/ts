/**
 * `agent_start({ taskId })` end to end through the MCP tool: schema field,
 * `meta.taskId` on the session, the claim, and the `taskClaim` answer.
 */

import { describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import { registerAgentTools } from "../agent-tools.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createTaskLedger } from "../orchestration/task-ledger.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

async function setup() {
  const sessionEvents = createSessionEventBus()
  const registry = createSessionsRegistry({ persist: false, sessionEvents })
  const ledger = createTaskLedger({
    registry,
    sessionEvents,
    supervisor: { attach: () => ({ policyId: "p" }), getStatus: () => undefined, onSettle: () => () => {} },
    gateRunner: async () => ({ passed: false }),
  })
  const resolveAgentAdapter: AgentAdapterResolver = async () => ({
    startSession: (async () => ({
      sessionId: "adapter_task_link_test",
      send: async function* () {},
      cancel: async () => {},
      close: async () => {},
    })) as never,
    commandPreview: "mock-adapter",
  })
  const server = new McpServer({ name: "task-link-server", version: "0.0.0" })
  registerAgentTools(server, { registry, resolveAgentAdapter, taskLedger: ledger })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "task-link-client", version: "0.0.0" })
  await client.connect(clientTransport)
  const start = async (args: Record<string, unknown>): Promise<Record<string, any>> => {
    const res = await client.callTool({ name: "agent_start", arguments: { harness: "claude-code", cwd: "/tmp", ...args } })
    const text = (res as { content: Array<{ type: string; text?: string }> }).content.find(c => c.type === "text")?.text
    return JSON.parse(text ?? "{}")
  }
  return { ledger, registry, start }
}

describe("agent_start taskId", () => {
  it("records the session on the task, claims it, and answers taskClaim", async () => {
    const { ledger, registry, start } = await setup()
    const created = ledger.create({ title: "t" }, { kind: "operator" })
    if (!created.ok) throw new Error("create failed")
    const taskId = created.task.taskId

    const first = await start({ taskId, label: "one" })
    expect(first.taskClaim).toBe("claimed")
    expect(registry.get(first.id)?.meta?.taskId).toBe(taskId)
    const claimed = ledger.get(taskId, { kind: "operator" })
    expect(claimed).toMatchObject({ owner: first.id, status: "in_progress", sessions: [first.id] })

    const second = await start({ taskId, label: "two" })
    expect(second).toMatchObject({ taskClaim: "linked-only", taskClaimReason: `owned-by-${first.id}` })
    // the answer keeps the claim fields whatever `fields` lists
    const picked = await start({ taskId, label: "three", fields: ["status"] })
    expect(picked.taskClaim).toBe("linked-only")
  })

  it("answers a reason, not an error, for an unknown task or a deduped spawn", async () => {
    const { ledger, start } = await setup()
    const unknown = await start({ taskId: "task_00000000", label: "x" })
    expect(unknown.id).toMatch(/^sess_/)
    expect(unknown.taskClaim).toBeUndefined()
    expect(unknown.taskClaimReason).toBe("not linked: task not found")

    const created = ledger.create({ title: "t" }, { kind: "operator" })
    if (!created.ok) throw new Error("create failed")
    const a = await start({ taskId: created.task.taskId, idempotencyKey: "same" })
    const b = await start({ taskId: created.task.taskId, idempotencyKey: "same" })
    expect(a.taskClaim).toBe("claimed")
    expect(b).toMatchObject({ id: a.id, deduped: true, taskClaimReason: "deduped" })
  })
})
