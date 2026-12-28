/**
 * `GET /sessions` serves the derived throughput block: present on a row whose
 * turns were timed, absent (not zeroed) on one that was never timed, and
 * reachable through the `?fields=` allowlist — the REST twin of what
 * `session_list` already returns, and what the CLI's `OUT/S` column reads.
 */

import { afterEach, describe, expect, it } from "vitest"
import { createServer } from "node:http"
import { AddressInfo } from "node:net"

import { startHttpServer, type AgentAdapterResolver } from "../http/http-server.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { AgentSessionLike, AgentStreamEvent } from "../sessions/sessions.js"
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
  return {
    start() {},
    stop() {},
    async fireNow() {},
  }
}

async function mcpServerFactory() {
  const { createMcpServer } = await import("@agentproto/mcp-server")
  return (await createMcpServer({ specs: [], name: "main", version: "0" })).server
}

const resolveAgentAdapter: AgentAdapterResolver = async () => ({
  async startSession() {
    throw new Error("not used in this test")
  },
  commandPreview: "mock-adapter",
})

let acpCounter = 0
function fakeAgentSession(prefix: string): AgentSessionLike {
  return {
    sessionId: `${prefix}_${acpCounter++}`,
    async *send(): AsyncIterable<AgentStreamEvent> {
      await new Promise(() => {}) // never resolves — keeps the session "running"
    },
    async cancel() {},
    async close() {},
  }
}

describe("GET /sessions — derived throughput block", () => {
  let stopServer: (() => Promise<void>) | undefined

  afterEach(async () => {
    await stopServer?.()
    stopServer = undefined
  })

  async function withServer(
    run: (port: number, registry: ReturnType<typeof createSessionsRegistry>) => Promise<void>,
  ): Promise<void> {
    const registry = createSessionsRegistry({ persist: false })
    const port = await freePort()
    const http = await startHttpServer({
      port,
      auth: { mode: "none" },
      mcpServerFactory,
      conversations: noopConversations(),
      events: createRuntimeEvents(),
      heartbeat: noopHeartbeat(),
      sessions: registry,
      resolveAgentAdapter,
      meta: { workspace: process.cwd(), registered: [] },
    })
    stopServer = () => http.stop()
    try {
      await run(port, registry)
    } finally {
      await http.stop()
      stopServer = undefined
    }
  }

  /** Give a session the counters a turn-timing run would leave on it: 200
   *  output tokens over 2 s of generation is exactly 100 tok/s. `get` returns
   *  the live descriptor (stamped in place, not copied), so the counters land
   *  on the row the route reads. */
  function timeSession(
    registry: ReturnType<typeof createSessionsRegistry>,
    id: string,
  ): void {
    const row = registry.get(id)
    expect(row).toBeTruthy()
    row!.genWallTokens = 200
    row!.genWallMs = 2_000
    row!.tokensOut = 200
  }

  it("carries `speed` on a timed row and omits it on an untimed one", async () => {
    await withServer(async (port, registry) => {
      const timed = registry.spawnAgent({
        workspaceSlug: "default",
        cwd: process.cwd(),
        agentSession: fakeAgentSession("agent"),
        adapterSlug: "fake",
      })
      const untimed = registry.spawnAgent({
        workspaceSlug: "default",
        cwd: process.cwd(),
        agentSession: fakeAgentSession("agent"),
        adapterSlug: "fake",
      })
      timeSession(registry, timed.id)

      const res = await fetch(`http://127.0.0.1:${port}/sessions`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        sessions: Array<{ id: string; speed?: { outputTokensPerSec?: number } }>
      }
      const byId = new Map(body.sessions.map(s => [s.id, s]))
      expect(byId.get(timed.id)?.speed?.outputTokensPerSec).toBe(100)
      // Untimed is not "0 tok/s", it is no block at all.
      expect(byId.get(untimed.id)).not.toHaveProperty("speed")
    })
  })

  it("serves the block through the ?fields= allowlist", async () => {
    await withServer(async (port, registry) => {
      const desc = registry.spawnAgent({
        workspaceSlug: "default",
        cwd: process.cwd(),
        agentSession: fakeAgentSession("agent"),
        adapterSlug: "fake",
      })
      timeSession(registry, desc.id)

      const res = await fetch(`http://127.0.0.1:${port}/sessions?fields=speed`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        sessions: Array<Record<string, unknown>>
      }
      const row = body.sessions.find(r => r.id === desc.id)
      expect(row).toBeTruthy()
      expect(Object.keys(row!).sort()).toEqual(["id", "speed"])
      expect(row!.speed).toMatchObject({ outputTokensPerSec: 100, genWallMs: 2_000 })
    })
  })
})
