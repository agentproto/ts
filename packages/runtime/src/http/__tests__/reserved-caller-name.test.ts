/**
 * Two caller names belong to the daemon alone: the identity it derives for an
 * owner's page opened from a messaging client (`owner-opening:<account>`) and
 * for an app link (`app-link:<account>`). Both are minted server side from what
 * the link credential claims, and both name the owner, so a request that
 * presents one in a carrier the daemon reads is claiming an identity it cannot
 * have. It is refused with 403 before any route reads the claim, in every
 * identity mode; a name that merely contains those words is not, and the routes
 * of the owner opening keep answering for a caller that claims nothing.
 */

import { describe, it, expect } from "vitest"
import { createServer } from "node:net"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer } from "../http-server.js"
import { createRuntimeEvents } from "../../events.js"
import type { ConversationStore } from "../../conversations/conversations.js"
import type { HeartbeatRunner } from "../../automation/heartbeat.js"
import { CALLER_SESSION_ID_HEADER } from "../../sessions/env.js"

const FINGERPRINT = "a".repeat(64)

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port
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

/** A real server with an empty MCP surface: enough to see what the prelude answers. */
async function start(identityMode?: "off" | "shadow" | "enforce") {
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    ...(identityMode ? { identity: { mode: async () => identityMode } } : {}),
    mcpServerFactory: async () => {
      const { server } = await createMcpServer({ specs: [], name: "main", version: "0" })
      return server
    },
    conversations: noopConversations(),
    events: createRuntimeEvents(),
    heartbeat: noopHeartbeat(),
    meta: { workspace: process.cwd(), registered: [] },
  })
  return {
    port,
    async stop() {
      await http.stop()
    },
  }
}

/** A JSON-RPC `initialize` on `/mcp`: what any caller of the MCP surface sends first. */
function initialize(port: number, path: string, headers: Record<string, string> = {}) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...headers },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "probe", version: "0" } },
    }),
  })
}

describe("a caller that presents a name the daemon reserves for itself", () => {
  it("is refused in the query, in the path and in the identity header", async () => {
    const server = await start()
    try {
      const query = await initialize(server.port, `/mcp?callerSessionId=owner-opening:${FINGERPRINT}`)
      expect(query.status).toBe(403)
      expect(await query.json()).toMatchObject({ error: "identity_reserved", message: "this caller name is reserved to the daemon" })

      const path = await initialize(server.port, `/mcp/caller/app-link:424242`)
      expect(path.status).toBe(403)
      expect(await path.json()).toMatchObject({ error: "identity_reserved" })

      const header = await initialize(server.port, "/mcp", { [CALLER_SESSION_ID_HEADER]: `app-link:424242` })
      expect(header.status).toBe(403)
      expect(await header.json()).toMatchObject({ error: "identity_reserved" })
    } finally {
      await server.stop()
    }
  })

  it("is refused whatever the case and the surrounding blank the claim is written with", async () => {
    const server = await start()
    try {
      const upper = await initialize(server.port, `/mcp?callerSessionId=Owner-Opening:${FINGERPRINT}`)
      expect(upper.status).toBe(403)

      const padded = await initialize(server.port, `/mcp?callerSessionId=${encodeURIComponent(" app-link:424242")}`)
      expect(padded.status).toBe(403)
    } finally {
      await server.stop()
    }
  })

  it.each(["off", "shadow", "enforce"] as const)("is refused in identity mode %s", async mode => {
    const server = await start(mode)
    try {
      const refused = await initialize(server.port, `/mcp?callerSessionId=app-link:424242`)
      expect(refused.status).toBe(403)
      expect(await refused.json()).toMatchObject({ error: "identity_reserved" })
    } finally {
      await server.stop()
    }
  })
})

describe("callers that claim nothing reserved", () => {
  it("keeps serving an ordinary session claim and no claim at all", async () => {
    const server = await start()
    try {
      const named = await initialize(server.port, "/mcp?callerSessionId=sess_a")
      expect(named.status).toBe(200)
      expect(await named.json()).toMatchObject({ result: { serverInfo: { name: "main" } } })

      const anonymous = await initialize(server.port, "/mcp")
      expect(anonymous.status).toBe(200)

      const embedded = await initialize(server.port, "/mcp?callerSessionId=sess_owner-opening:x")
      expect(embedded.status).toBe(200)
    } finally {
      await server.stop()
    }
  })

  it("leaves the owner opening's own routes answering for themselves", async () => {
    const server = await start()
    try {
      const page = await fetch(`http://127.0.0.1:${server.port}/owner-opening/`)
      expect(page.status).not.toBe(403)
      expect(await page.text()).not.toContain("identity_reserved")
    } finally {
      await server.stop()
    }
  })
})
