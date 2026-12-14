/**
 * `GET /health` carries the AIP-53 app-data backup projection
 * (`appBackup`) when the daemon wires `meta.appBackup` — the wiring that
 * `daemon_health` gets separately, and the regression the first review
 * caught (the projection existed on the MCP tool but never reached HTTP).
 */

import { describe, expect, it } from "vitest"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { createRuntimeEvents } from "../events.js"

const noopConversations = (): ConversationStore => ({
  async open() {},
  async appendTurn() {},
  async read() {
    return { meta: {} as never, turns: [] }
  },
  async list() {
    return []
  },
  pathFor: (id: string) => id,
})
const noopHeartbeat = (): HeartbeatRunner => ({ start() {}, stop() {}, async fireNow() {} })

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

const APP_BACKUP = {
  configured: true,
  stale: false,
  lastSuccessAt: "2026-12-02T18:00:00.000Z",
  lastAttemptAt: "2026-12-02T18:00:00.000Z",
  lastError: null,
  maxAgeMs: 3_600_000,
  frequencyMs: 1_800_000,
}

describe("GET /health appBackup", () => {
  it("reports appBackup when meta.appBackup is wired", async () => {
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => {
        const { createMcpServer } = await import("@agentproto/mcp-server")
        return (await createMcpServer({ specs: [], name: "main", version: "0" })).server
      },
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [], appBackup: () => APP_BACKUP },
    } as unknown as RuntimeHttpServerOptions)
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { appBackup?: typeof APP_BACKUP }
      expect(body.appBackup).toEqual(APP_BACKUP)
    } finally {
      await http.stop()
    }
  })

  it("omits appBackup when the hook is not wired", async () => {
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory: async () => {
        const { createMcpServer } = await import("@agentproto/mcp-server")
        return (await createMcpServer({ specs: [], name: "main", version: "0" })).server
      },
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      meta: { workspace: process.cwd(), registered: [] },
    } as unknown as RuntimeHttpServerOptions)
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { appBackup?: unknown }
      expect(body.appBackup).toBeUndefined()
    } finally {
      await http.stop()
    }
  })
})
