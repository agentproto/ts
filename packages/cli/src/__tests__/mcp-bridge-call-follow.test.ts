/**
 * End-to-end over a real in-process daemon: the stdio bridge's
 * `forwardBridgeTool` stamps the per-call Desktop identity, so concurrent
 * chats routed through one root MCP connection each get their own follower
 * and external inbox. Lives in the CLI package (which owns the bridge and
 * depends on the runtime) rather than in the runtime's own suite, so no
 * package type-checks another package's source by relative path.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:net"
import type { AddressInfo } from "node:net"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { createGateway, type AgentSessionLike, type GatewayHandle } from "@agentproto/runtime"

import { forwardBridgeTool } from "../commands/mcp-bridge-call.js"

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

function liveSession(): AgentSessionLike {
  return {
    sessionId: "acp_bridge_follow",
    pid: process.pid,
    async *send() {
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
  }
}

describe("mcp bridge forwarding + session_follow", () => {
  let workspace: string
  let gateway: GatewayHandle
  let followerId: string
  let root: Client
  let base: string

  beforeAll(async () => {
    workspace = await mkdtemp(join(tmpdir(), "agentproto-bridge-follow-"))
    gateway = await createGateway({
      workspace,
      specs: [],
      port: await freePort(),
      boot: false,
      persist: false,
      persistPath: join(workspace, "sessions.json"),
    })
    followerId = gateway.sessions.spawnAgent({
      workspaceSlug: "default",
      cwd: workspace,
      agentSession: liveSession(),
      adapterSlug: "claude-code",
    }).id
    base = `${gateway.url}/mcp`
    root = new Client({ name: "desktop-test", version: "0" })
    // The first MCP server build probes the installed provider packages once
    // per process (several seconds on a slow runner). That one-time warmup is
    // setup, not part of the per-test budget.
    await root.connect(new StreamableHTTPClientTransport(new URL(base)))
  })

  afterAll(async () => {
    await root?.close()
    await gateway?.stop()
    await rm(workspace, { recursive: true, force: true })
  })

  it("routes concurrent Desktop chats by per-call identity and exposes the host-wake boundary", async () => {
    const parse = (r: unknown) => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text)
    const watched = gateway.sessions.spawnAgent({
      workspaceSlug: "default", cwd: workspace, adapterSlug: "codex",
      agentSession: {
        ...liveSession(),
        async *send() {
          yield { kind: "text-delta", text: "Finished the watched task." }
          yield { kind: "turn-end", reason: "completed" }
        },
      },
    })

    const results = await Promise.all(["chat-a", "chat-b"].map(thread_id => forwardBridgeTool(root, base, {
      name: "session_follow",
      arguments: { selector: { sessionIds: [watched.id] }, events: ["turn-end"], batchMs: 0 },
      _meta: { "x-codex-turn-metadata": JSON.stringify({ thread_id }) },
    }, "codex")))
    for (const [i, result] of results.entries()) {
      const created = parse(result)
      expect(created.ok).toBe(true)
      expect(created.follow.follower).toBe(`codex:chat-${i === 0 ? "a" : "b"}`)
      expect(created.follow.urgency).toBe("next-turn")
      expect(created.delivery).toMatchObject({ mode: "external-inbox", wakesFollower: false })
    }

    // This is the actual daemon guarantee: the next-turn digest reaches
    // the SAME chat's external inbox. A host must start the Desktop turn.
    await gateway.sessions.enqueuePrompt(watched.id, "finish")
    await vi.waitFor(() => {
      for (const id of ["codex:chat-a", "codex:chat-b"]) {
        const inbox = gateway.sessions.listInbox(id)!
        expect(inbox).toHaveLength(1)
        expect(inbox[0]).toMatchObject({ to: id, urgency: "next-turn", kind: "notice" })
        expect(inbox[0]!.text).toContain(watched.id)
      }
    })

    // The host can consume/ack with the same metadata, without storing an
    // agentproto session id. Ack one chat without consuming the other's.
    const hostRead = parse(await forwardBridgeTool(root, base, {
      name: "inbox_wait", arguments: { ack: false, timeoutMs: 1000 },
      _meta: { "x-codex-turn-metadata": { thread_id: "chat-a" } },
    }, "codex"))
    expect(hostRead.messages).toHaveLength(1)
    expect(hostRead.messages[0]).toMatchObject({
      id: gateway.sessions.listInbox("codex:chat-a")![0]!.id, urgency: "next-turn",
    })
    expect(gateway.sessions.listInbox("codex:chat-a")).toHaveLength(1)
    await forwardBridgeTool(root, base, {
      name: "inbox_ack", arguments: { ids: [hostRead.messages[0].id] },
      _meta: { "x-codex-turn-metadata": { thread_id: "chat-a" } },
    }, "codex")
    expect(gateway.sessions.listInbox("codex:chat-a")).toHaveLength(0)
    expect(gateway.sessions.listInbox("codex:chat-b")).toHaveLength(1)

    // No metadata on a later call must NOT reuse either chat's identity.
    const missing = parse(await forwardBridgeTool(root, base, {
      name: "session_follow", arguments: { selector: { all: true } },
    }, "codex"))
    expect(missing).toMatchObject({ ok: false, error: "no_follower" })
    expect(missing.message).toContain("host wake handler")

    // An explicit follower still wins even when Desktop metadata is present.
    const explicit = parse(await forwardBridgeTool(root, base, {
      name: "session_follow",
      arguments: { follower: followerId, selector: { all: true } },
      _meta: { "x-codex-turn-metadata": { thread_id: "chat-a" } },
    }, "codex"))
    expect(explicit.follow.follower).toBe(followerId)
    expect(explicit).not.toHaveProperty("delivery")
  })
})
