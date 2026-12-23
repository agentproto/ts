/**
 * A Claude Desktop conversation answers a message addressed to its own
 * `cc:<id>` row with `message_reply`. The MCP caller is the shared
 * `claude-desktop` identity, so the original is looked up under the declared
 * `cc:<id>` (`declaredSender`) instead of the shared row.
 */

import { describe, it, expect, vi } from "vitest"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"
import type { Grant } from "@agentproto/policy"

import { registerMessageTools } from "../messaging/message-tools.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import type { SessionMessage } from "../messaging/session-message.js"
import type { AgentSessionLike, AgentStreamEvent, SessionDescriptor } from "../sessions/sessions.js"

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

function spawnNode(
  registry: SessionsRegistry,
  workspaceSlug: string,
  label: string,
  parentSessionId?: string,
): SessionDescriptor {
  return registry.spawnAgent({
    ...(parentSessionId ? { parentSessionId } : {}),
    workspaceSlug,
    cwd: "/tmp",
    agentSession: fakeAgentSession(),
    adapterSlug: "mock",
    label,
    depth: 0,
  })
}

async function harness(opts: {
  registry: SessionsRegistry
  callerSessionId?: string
  allowInterrupt?: boolean
  messagingGrants?: readonly Grant[]
  anonymousSend?: "block" | "label"
}) {
  const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
  registerMessageTools(server, {
    registry: opts.registry,
    ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
    allowSameWorkspace: true,
    ...(opts.anonymousSend ? { anonymousSend: opts.anonymousSend } : {}),
    ...(opts.allowInterrupt ? { allowInterrupt: true } : {}),
    ...(opts.messagingGrants ? { messagingGrants: opts.messagingGrants } : {}),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "test", version: "0.0.1" })
  await client.connect(clientTransport)
  const call = async (args: Record<string, unknown>) => {
    const r = await client.callTool({ name: "message_send", arguments: args })
    const text = (r as { content: Array<{ text: string }> }).content[0]!.text
    return { isError: (r as { isError?: boolean }).isError === true, body: JSON.parse(text) as Record<string, any> }
  }
  const reply = async (args: Record<string, unknown>) => {
    const r = await client.callTool({ name: "message_reply", arguments: args })
    const text = (r as { content: Array<{ text: string }> }).content[0]!.text
    return { isError: (r as { isError?: boolean }).isError === true, body: JSON.parse(text) as Record<string, any> }
  }
  return { client, call, reply, close: async () => client.close() }
}

const SHARED = "claude-desktop"
const CHAT = "cc:a566c318-da3a-40c1-9128-30a48e8def12"

function world() {
  const registry = createSessionsRegistry({ persist: false })
  // Non-root on purpose: a ROOT session may write first to a Desktop row
  // (messaging.externalInbound), which these negative cases must not hit.
  const root = spawnNode(registry, "demo-app", "root")
  const brain = spawnNode(registry, "demo-app", "brain", root.id)
  vi.spyOn(registry, "enqueuePrompt").mockResolvedValue({ queued: false })
  registry.touchExternal({ id: SHARED, host: "claude-desktop" })
  const send = vi.spyOn(registry, "sendMessage")
  return { registry, brain, send }
}

const BRAIN_MSG = "msg_brain0001"

function receivedByChat(
  registry: SessionsRegistry,
  brainId: string,
  from: SessionMessage["from"] = { sessionId: brainId, relation: "granted" },
) {
  const original = {
    id: BRAIN_MSG,
    ts: new Date().toISOString(),
    to: CHAT,
    from,
    kind: "notice",
    urgency: "next-turn",
    correlationId: BRAIN_MSG,
    text: "hello",
  } as unknown as SessionMessage
  const real = registry.findReceivedMessage.bind(registry)
  vi.spyOn(registry, "findReceivedMessage").mockImplementation((id, mid) =>
    id === CHAT && mid === BRAIN_MSG ? original : real(id, mid),
  )
}

describe("message_reply from a Desktop conversation", () => {
  it("answers a message received by its cc: row under messaging.reply in the default label mode", async () => {
    const { registry, brain, send } = world()
    receivedByChat(registry, brain.id)
    const h = await harness({ registry, callerSessionId: SHARED })
    try {
      const r = await h.reply({ replyTo: BRAIN_MSG, text: "answer", declaredSender: CHAT })
      expect(r.isError).toBe(false)
      expect(r.body).toMatchObject({ ok: true, to: brain.id })
      expect(send.mock.calls.at(-1)![0]).toMatchObject({ to: brain.id, replyTo: BRAIN_MSG })
      expect(send.mock.calls.at(-1)![0].from).toMatchObject({ declaredSender: CHAT })
      expect(send.mock.calls.at(-1)![1]?.decision).toMatchObject({
        allow: true,
        rule: "messaging.reply",
      })
    } finally {
      await h.close()
    }
  })

  it("is admitted by the reply rule even when anonymous sends are blocked", async () => {
    const { registry, brain, send } = world()
    receivedByChat(registry, brain.id)
    const h = await harness({ registry, callerSessionId: SHARED, anonymousSend: "block" })
    try {
      const r = await h.reply({ replyTo: BRAIN_MSG, text: "answer", declaredSender: CHAT })
      expect(r.isError).toBe(false)
      expect(r.body).toMatchObject({ ok: true, to: brain.id })
      expect(send.mock.calls.at(-1)![0]).toMatchObject({ to: brain.id, replyTo: BRAIN_MSG })
      expect(send.mock.calls.at(-1)![1]?.decision).toMatchObject({
        allow: true,
        rule: "messaging.reply",
      })
    } finally {
      await h.close()
    }
  })

  it("labels the reply as a reply to an unverified original in the default label mode", async () => {
    const { registry, brain, send } = world()
    const origin = "cc:0f2f0c8e-6a0b-4c5f-9a5e-111111111111"
    registry.touchExternal({ id: origin, host: "claude-desktop" })
    receivedByChat(registry, brain.id, {
      sessionId: origin,
      relation: "granted",
      unverified: true,
      label: "other-chat",
    })
    const h = await harness({ registry, callerSessionId: SHARED })
    try {
      const r = await h.reply({ replyTo: BRAIN_MSG, text: "answer", declaredSender: CHAT })
      expect(r.isError).toBe(false)
      expect(r.body).toMatchObject({ ok: true, to: origin, replyToUnverified: true })
      expect(send.mock.calls.at(-1)![1]?.decision).toMatchObject({
        allow: true,
        rule: "messaging.reply",
      })
      const sent = send.mock.calls.at(-1)![0]
      expect(sent.to).toBe(origin)
      expect(sent.text).toBe(
        `[declared sender: ${CHAT}, unverified] [reply to unverified sender: other-chat] answer`,
      )
    } finally {
      await h.close()
    }
  })

  it("explains how to reply when the shared identity omits declaredSender", async () => {
    const { registry, brain } = world()
    receivedByChat(registry, brain.id)
    const h = await harness({ registry, callerSessionId: SHARED })
    try {
      const r = await h.reply({ replyTo: BRAIN_MSG, text: "answer" })
      expect(r.isError).toBe(true)
      expect(r.body.error).toBe("unknown_message")
      expect(r.body.message).toContain("declaredSender")
    } finally {
      await h.close()
    }
  })

  it("refuses declaredSender from a real session", async () => {
    const { registry, brain } = world()
    receivedByChat(registry, brain.id)
    const h = await harness({ registry, callerSessionId: brain.id })
    try {
      const r = await h.reply({ replyTo: BRAIN_MSG, text: "answer", declaredSender: CHAT })
      expect(r.isError).toBe(true)
      expect(r.body.error).toBe("declared_sender_refused")
    } finally {
      await h.close()
    }
  })
})
