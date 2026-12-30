/**
 * HTTP surface of the typed-message inbox (AIP-46 §Session messages):
 * `POST /sessions/:id/messages`, `GET /sessions/:id/inbox`,
 * `POST /sessions/:id/inbox/ack`.
 */

import { describe, it, expect, vi } from "vitest"
import { createServer } from "node:http"
import { AddressInfo } from "node:net"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createMcpServer } from "@agentproto/mcp-server"

import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import { createSessionMessage } from "../messaging/session-message.js"
import { startHttpServer, type AgentAdapterResolver } from "../http/http-server.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"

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

const conversations: ConversationStore = {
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
const heartbeat: HeartbeatRunner = { start() {}, stop() {}, async fireNow() {} }

function idle(sessionId: string): AgentSessionLike {
  return {
    sessionId,
    async *send() {
      return
    },
    async cancel() {},
    async close() {},
  }
}

describe("typed-message HTTP routes", () => {
  it("send as human / as a child (ACL), list the inbox, ack it", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "inbox-http-"))
    const registry = createSessionsRegistry({ persist: false, transcriptDir: tmp })
    const parent = registry.spawnAgent({ workspaceSlug: "w", cwd: "/tmp", agentSession: idle("p"), adapterSlug: "fake" })
    const child = registry.spawnAgent({
      workspaceSlug: "w",
      cwd: "/tmp",
      agentSession: idle("c"),
      adapterSlug: "fake",
      parentSessionId: parent.id,
      depth: 1,
    })
    // A DIFFERENT workspace: a same-workspace session is allowed by default
    // (`defaults.messaging.allowSameWorkspace`), exactly as for `message_send`.
    const stranger = registry.spawnAgent({ workspaceSlug: "other", cwd: "/tmp", agentSession: idle("s"), adapterSlug: "fake" })
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({ startSession: vi.fn(), commandPreview: "x" })
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "t", version: "0" })).server,
      conversations,
      events: createRuntimeEvents(),
      heartbeat,
      sessions: registry,
      resolveAgentAdapter,
      meta: { workspace: process.cwd(), registered: [] },
    })
    const base = `http://127.0.0.1:${port}`
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    try {
      // Unproven local caller (operator ACL, unknown sender) → fyi (no wake).
      const h = await post(`/sessions/${parent.id}/messages`, { text: "note from me", urgency: "fyi" })
      expect(h.status).toBe(200)
      const hb = (await h.json()) as { relation: string; messageId: string; delivered: { via: string } }
      expect(hb).toMatchObject({ relation: "unknown", delivered: { via: "inbox" } })

      // Child → parent via the trusted callerSessionId query.
      const c = await post(`/sessions/${parent.id}/messages?callerSessionId=${child.id}`, {
        text: "done",
        kind: "done",
        urgency: "fyi",
      })
      expect(c.status).toBe(200)
      expect(await c.json()).toMatchObject({ relation: "child" })

      // Stranger → parent: refused. A body `from` is refused outright.
      expect((await post(`/sessions/${parent.id}/messages?callerSessionId=${stranger.id}`, { text: "x" })).status).toBe(403)
      expect((await post(`/sessions/${parent.id}/messages`, { text: "x", from: { relation: "child" } })).status).toBe(400)
      expect((await post(`/sessions/${parent.id}/messages`, { text: "x", kind: "nope" })).status).toBe(400)

      const inbox = (await (await fetch(`${base}/sessions/${parent.id}/inbox`)).json()) as {
        inbox: Array<{ id: string; from: { relation: string } }>
      }
      expect(inbox.inbox.map(m => m.from.relation)).toEqual(["unknown", "child"])

      const ack = await post(`/sessions/${parent.id}/inbox/ack`, { ids: [hb.messageId] })
      expect(await ack.json()).toMatchObject({ acked: [hb.messageId] })
      const after = (await (await fetch(`${base}/sessions/${parent.id}/inbox`)).json()) as { inbox: unknown[] }
      expect(after.inbox).toHaveLength(1)
      expect((await post(`/sessions/${parent.id}/inbox/ack`, { ids: 3 })).status).toBe(400)
      expect((await fetch(`${base}/sessions/sess_nope/inbox`)).status).toBe(404)
    } finally {
      await http.stop()
      registry.shutdown()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("writes exactly one delivery-ledger line after the message outcome is known", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "inbox-http-ledger-"))
    const ledgerPath = join(tmp, "delivery-ledger.jsonl")
    const registry = createSessionsRegistry({ persist: false, transcriptDir: tmp })
    const parent = registry.spawnAgent({ workspaceSlug: "w", cwd: "/tmp", agentSession: idle("p"), adapterSlug: "fake" })
    let resolveSend!: (value: unknown) => void
    const gate = new Promise<unknown>(resolve => {
      resolveSend = resolve
    })
    let pendingMessage: { id: string; urgency: string } | undefined
    vi.spyOn(registry, "sendMessage").mockImplementation((async (msg: { id: string; urgency: string }) => {
      pendingMessage = msg
      return gate
    }) as typeof registry.sendMessage)
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({ startSession: vi.fn(), commandPreview: "x" })
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "t", version: "0" })).server,
      conversations,
      events: createRuntimeEvents(),
      heartbeat,
      sessions: registry,
      resolveAgentAdapter,
      ledgerPath,
      meta: { workspace: process.cwd(), registered: [] },
    })
    const base = `http://127.0.0.1:${port}`
    try {
      const pending = fetch(`${base}/sessions/${parent.id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "steer me", urgency: "steer", kind: "blocker" }),
      })
      await vi.waitFor(() => expect(pendingMessage).toBeDefined())
      expect(existsSync(ledgerPath)).toBe(false)

      resolveSend({
        messageId: pendingMessage!.id,
        queued: false,
        urgencyApplied: "steer",
        delivered: { via: "turn" },
      })
      const response = await pending
      expect(response.status).toBe(200)

      const lines = readFileSync(ledgerPath, "utf8").trim().split("\n")
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0]!)).toMatchObject({
        producer: "message",
        subscriptionId: "message:http",
        type: "message.blocker",
        subject: "unknown",
        target: { kind: "session", id: parent.id },
        eventId: pendingMessage!.id,
        messageId: pendingMessage!.id,
        level: 3,
        cap: 3,
        rule: "sender-urgency",
        applied: false,
        outcome: "delivered",
      })
    } finally {
      await http.stop()
      registry.shutdown()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("admits a reply addressed to the reply address the original declared, and only that", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "inbox-http-reply-address-"))
    const registry = createSessionsRegistry({ persist: false, transcriptDir: tmp })
    const root = registry.spawnAgent({ workspaceSlug: "w", cwd: "/tmp", agentSession: idle("r"), adapterSlug: "fake" })
    // Non-root on purpose: a root session may write first to a Desktop row.
    const brain = registry.spawnAgent({
      workspaceSlug: "w",
      cwd: "/tmp",
      agentSession: idle("b"),
      adapterSlug: "fake",
      parentSessionId: root.id,
    })
    // The shared Claude Desktop identity and the chat's own declared row:
    // no tree edge, no workspace — only the declared address links them.
    registry.touchExternal({ id: "claude-desktop", host: "claude-desktop" })
    registry.touchExternal({ id: "cc:chat-1", host: "claude-desktop" })
    const original = createSessionMessage({
      to: brain.id,
      from: { sessionId: "claude-desktop", relation: "granted", unverified: true, declaredSender: "cc:chat-1" },
      text: "ping",
      replyAddress: "cc:chat-1",
    })
    await registry.sendMessage(original, { source: "t", origin: "t" })
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({ startSession: vi.fn(), commandPreview: "x" })
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => (await createMcpServer({ specs: [], name: "t", version: "0" })).server,
      conversations,
      events: createRuntimeEvents(),
      heartbeat,
      sessions: registry,
      resolveAgentAdapter,
      meta: { workspace: process.cwd(), registered: [] },
    })
    const base = `http://127.0.0.1:${port}`
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    try {
      // Same message, no replyTo: the declared address alone grants nothing.
      expect(
        (
          await post(`/sessions/cc:chat-1/messages?callerSessionId=${brain.id}`, { text: "x" })
        ).status,
      ).toBe(403)
      const r = await post(`/sessions/cc:chat-1/messages?callerSessionId=${brain.id}`, {
        text: "answer",
        replyTo: original.id,
      })
      expect(r.status).toBe(200)
      expect(await r.json()).toMatchObject({ relation: "granted" })
      const inbox = (await (await fetch(`${base}/sessions/cc:chat-1/inbox`)).json()) as {
        inbox: Array<{ text: string }>
      }
      expect(inbox.inbox).toHaveLength(1)
      expect(inbox.inbox[0]!.text).toBe("[reply to unverified sender: claude-desktop] answer")
    } finally {
      await http.stop()
      registry.shutdown()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
