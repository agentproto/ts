/**
 * A reply addressed to the REPLY ADDRESS a received message declared
 * (`reply-address` / `declared-sender`, e.g. `cc:<id>` from the shared
 * Claude Desktop identity) must reach that address (rule `messaging.reply`):
 * without it the daemon advertises an address its own ACL then refuses.
 *
 *  - `message_send` with `to` set to the declared address and `replyTo` set
 *    to the message id is admitted — whatever the relation — and delivered
 *    labelled unverified, capped at steer, never interrupt.
 *  - `message_reply` routes to the declared address when it names a live
 *    recipient, and falls back to the attested sender when it does not.
 *  - The address alone grants nothing: no `replyTo`, a made-up one, or a
 *    message that declared a different address stays `forbidden_recipient`;
 *    an explicit `session:message` deny still wins.
 */

import { describe, it, expect, vi } from "vitest"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { createMcpServer } from "@agentproto/mcp-server"
import type { Grant } from "@agentproto/policy"

import { registerMessageTools } from "../message-tools.js"
import { decide } from "../permissions.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions.js"
import type { AgentSessionLike, AgentStreamEvent, SessionDescriptor } from "../sessions.js"

function fakeAgentSession(): AgentSessionLike {
  return {
    sessionId: "acp_test",
    // eslint-disable-next-line require-yield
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
}) {
  const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
  registerMessageTools(server, {
    registry: opts.registry,
    ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
    allowSameWorkspace: true,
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

/** The shared identity writes to the brain, declaring its real chat address. */
async function receiveDeclared(registry: SessionsRegistry, brainId: string, declared = CHAT) {
  const h = await harness({ registry, callerSessionId: SHARED })
  try {
    const r = await h.call({ to: brainId, text: "ping", declaredSender: declared })
    expect(r.isError).toBe(false)
    return r.body.messageId as string
  } finally {
    await h.close()
  }
}

describe("reply to a declared reply address", () => {
  it("message_send to the declared address is admitted, labelled, and capped at steer", async () => {
    const { registry, brain, send } = world()
    // The chat's own CLI registers its cc: row (no owner, no workspace): the
    // pair has no relation the switches could admit.
    registry.touchExternal({ id: CHAT, host: "claude-desktop" })
    const id = await receiveDeclared(registry, brain.id)
    send.mockClear()
    const h = await harness({ registry, callerSessionId: brain.id, allowInterrupt: true })
    try {
      const r = await h.call({ to: CHAT, text: "answer", replyTo: id, urgency: "interrupt" })
      expect(r.isError).toBe(false)
      expect(r.body).toMatchObject({ ok: true, to: CHAT, replyToUnverified: true })
      // A reply admitted by messaging.reply never requests interrupt, even
      // for an external row that has no daemon turn to cancel.
      expect(r.body.urgencyApplied).toBe("steer")
      expect(send).toHaveBeenCalledTimes(1)
      const sent = send.mock.calls[0]![0]
      expect(sent).toMatchObject({ to: CHAT, replyTo: id })
      expect(sent.text).toBe("[reply to unverified sender: claude-desktop] answer")
      expect(sent.from).toMatchObject({ sessionId: brain.id })
      expect(sent.from.unverified).toBeUndefined()
      // A reply never carries the interrupt grant down.
      expect(send.mock.calls[0]![1]?.allowInterrupt).not.toBe(true)
    } finally {
      await h.close()
    }
  })

  it("message_reply routes to the declared address, not the shared identity", async () => {
    const { registry, brain, send } = world()
    registry.touchExternal({ id: CHAT, host: "claude-desktop" })
    const id = await receiveDeclared(registry, brain.id)
    send.mockClear()
    const h = await harness({ registry, callerSessionId: brain.id })
    try {
      const r = await h.reply({ replyTo: id, text: "answer" })
      expect(r.isError).toBe(false)
      expect(r.body).toMatchObject({ ok: true, to: CHAT })
      expect(r.body.replyNote).toContain("declared")
      expect(send.mock.calls[0]![0]).toMatchObject({ to: CHAT, replyTo: id })
    } finally {
      await h.close()
    }
  })

  it("message_reply falls back to the attested sender when the declared row is gone", async () => {
    const { registry, brain, send } = world()
    // No cc: row was ever registered for the declared address.
    const id = await receiveDeclared(registry, brain.id)
    send.mockClear()
    const h = await harness({ registry, callerSessionId: brain.id })
    try {
      const r = await h.reply({ replyTo: id, text: "answer" })
      expect(r.isError).toBe(false)
      expect(r.body).toMatchObject({ ok: true, to: SHARED })
      expect(send.mock.calls[0]![0].to).toBe(SHARED)
    } finally {
      await h.close()
    }
  })

  it("the declared address alone grants nothing: no replyTo stays forbidden", async () => {
    const { registry, brain, send } = world()
    registry.touchExternal({ id: CHAT, host: "claude-desktop" })
    await receiveDeclared(registry, brain.id)
    send.mockClear()
    const h = await harness({ registry, callerSessionId: brain.id })
    try {
      const r = await h.call({ to: CHAT, text: "answer" })
      expect(r.isError).toBe(true)
      expect(r.body.error).toBe("forbidden_recipient")
      expect(send).not.toHaveBeenCalled()
    } finally {
      await h.close()
    }
  })

  it("a made-up replyTo, or an original that declared a different address, stays forbidden", async () => {
    const { registry, brain, send } = world()
    registry.touchExternal({ id: CHAT, host: "claude-desktop" })
    const id = await receiveDeclared(registry, brain.id, "cc:other-chat")
    send.mockClear()
    const h = await harness({ registry, callerSessionId: brain.id })
    try {
      const madeUp = await h.call({ to: CHAT, text: "x", replyTo: "msg_doesnotexist" })
      expect(madeUp.isError).toBe(true)
      expect(madeUp.body.error).toBe("forbidden_recipient")
      const otherAddress = await h.call({ to: CHAT, text: "x", replyTo: id })
      expect(otherAddress.isError).toBe(true)
      expect(otherAddress.body.error).toBe("forbidden_recipient")
      expect(send).not.toHaveBeenCalled()
    } finally {
      await h.close()
    }
  })

  it("a replyTo naming a message from another sender never opens the address", async () => {
    const { registry, brain, send } = world()
    registry.touchExternal({ id: CHAT, host: "claude-desktop" })
    const colleague = spawnNode(registry, "demo-app", "colleague", brain.id)
    const id = await receiveDeclared(registry, colleague.id)
    send.mockClear()
    const h = await harness({ registry, callerSessionId: brain.id })
    try {
      // The brain never received that message, and the colleague is not CHAT.
      const r = await h.call({ to: CHAT, text: "x", replyTo: id })
      expect(r.isError).toBe(true)
      expect(r.body.error).toBe("forbidden_recipient")
      expect(send).not.toHaveBeenCalled()
    } finally {
      await h.close()
    }
  })

  it("an explicit session:message deny still refuses the declared-address reply", async () => {
    const { registry, brain, send } = world()
    registry.touchExternal({ id: CHAT, host: "claude-desktop" })
    const id = await receiveDeclared(registry, brain.id)
    send.mockClear()
    const deny: Grant = {
      principal: "*",
      effect: "deny",
      actions: [{ action: "session:message", scope: CHAT }],
    }
    const h = await harness({ registry, callerSessionId: brain.id, messagingGrants: [deny] })
    try {
      const r = await h.call({ to: CHAT, text: "answer", replyTo: id })
      expect(r.isError).toBe(true)
      expect(r.body.error).toBe("forbidden_recipient")
      expect(send).not.toHaveBeenCalled()
    } finally {
      await h.close()
    }
  })
})

describe("reply-address admission in the ACL", () => {
  it("admits under messaging.reply and refuses the interrupt, at the declared address", () => {
    const { registry, brain } = world()
    registry.touchExternal({ id: CHAT, host: "claude-desktop" })
    const chat = registry.get(CHAT)!
    const ctx = {
      messaging: { agentInterrupt: "allow" as const },
      reply: {
        messageId: "msg_a",
        originalSenderOf: () => undefined,
        replyAddressOf: () => CHAT,
      },
    }
    const res = { kind: "session", session: chat } as const
    const message = decide({ kind: "session", session: brain }, "session.message", res, ctx)
    expect(message).toMatchObject({ allow: true, rule: "messaging.reply" })
    expect(message.reason).toContain("declared this reply address")
    expect(decide({ kind: "session", session: brain }, "session.message.interrupt", res, ctx).allow).toBe(false)
  })
})
