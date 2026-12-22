/**
 * `waitingOn` over `GET /sessions`: stable bytes (and so a stable strong
 * ETag) across identical reads, and a `?since=` delta that re-includes an
 * idle row whose wait state moved without touching `lastActivityAt`.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import { AddressInfo } from "node:net"

import { startHttpServer, type AgentAdapterResolver } from "../http/http-server.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import type { AgentSessionLike, AgentStreamEvent } from "../sessions/sessions.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { buildWaitingOnIndex, type WaitingOnFollowSource, type WaitingOnApprovalSource } from "../sessions/waiting-on.js"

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

describe("GET /sessions with waitingOn", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  async function withServer(
    run: (
      port: number,
      registry: ReturnType<typeof createSessionsRegistry>,
      src: { follows: WaitingOnFollowSource[]; approvals: WaitingOnApprovalSource[] },
    ) => Promise<void>,
  ): Promise<void> {
    const src = { follows: [] as WaitingOnFollowSource[], approvals: [] as WaitingOnApprovalSource[] }
    const registry = createSessionsRegistry({
      persist: false,
      waitingOnIndex: ctx =>
        buildWaitingOnIndex({ listFollows: () => src.follows, listHeldApprovals: () => src.approvals }, ctx),
    })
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
    try {
      await run(port, registry, src)
    } finally {
      await http.stop()
      registry.shutdown()
    }
  }

  const spawn = (registry: ReturnType<typeof createSessionsRegistry>): string =>
    registry.spawnAgent({
      workspaceSlug: "default",
      cwd: process.cwd(),
      agentSession: fakeAgentSession("agent"),
      adapterSlug: "fake",
    }).id

  it("serves byte-identical bodies and etags on two reads with no change", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"))
    await withServer(async (port, registry, src) => {
      const a = spawn(registry)
      const b = spawn(registry)
      src.follows.push({ id: "fol_1", follower: a, createdAt: "2026-12-12T09:00:00.000Z", expiresAt: "2026-12-19T09:00:00.000Z", selector: { sessionIds: [b] } })
      src.approvals.push({ id: "apr_1", title: "Ship", status: "pending", requestedBy: { sessionId: a }, requestedAt: "2026-12-12T09:30:00.000Z", expiresAt: "2026-12-13T09:30:00.000Z" })
      registry.incWatchers(b, { watcherSessionId: a, event: "turn-end", since: "2026-12-12T09:45:00.000Z" })

      const read = async (q = ""): Promise<{ body: string; etag: string | null }> => {
        const res = await fetch(`http://127.0.0.1:${port}/sessions${q}`)
        expect(res.status).toBe(200)
        return { body: await res.text(), etag: res.headers.get("etag") }
      }

      const full1 = await read()
      const full2 = await read()
      expect(full2.body).toBe(full1.body)
      expect(full2.etag).toBe(full1.etag)
      const rows = (JSON.parse(full1.body) as { sessions: Array<{ id: string; waitingOn?: Array<{ kind: string }> }> }).sessions
      expect(rows.find(r => r.id === a)?.waitingOn?.map(w => w.kind)).toEqual(["approval", "follow"])
      expect(rows.find(r => r.id === b)?.waitingOn?.map(w => w.kind)).toEqual(["supervisor"])

      // Nothing in the wait projection is relative to "now": the same bytes
      // ten minutes later.
      const q = "?fields=waitingOn,waitingOnMore,waitStateChangedAt"
      const proj1 = await read(q)
      vi.setSystemTime(new Date("2026-12-12T10:10:00.000Z"))
      const proj2 = await read(q)
      expect(proj2.body).toBe(proj1.body)
      expect(proj2.etag).toBe(proj1.etag)

      const res = await fetch(`http://127.0.0.1:${port}/sessions${q}`, { headers: { "if-none-match": proj1.etag! } })
      expect(res.status).toBe(304)
    })
  })

  it("?since re-includes a session that reached a terminal state without new activity", async () => {
    await withServer(async (port, registry) => {
      const a = spawn(registry)
      const b = spawn(registry)
      await (await fetch(`http://127.0.0.1:${port}/sessions`)).text()
      const checkpoint = new Date(Date.now() + 5).toISOString()
      await new Promise(r => setTimeout(r, 10))
      expect(registry.kill(a)).toBe(true)
      const res = await fetch(`http://127.0.0.1:${port}/sessions?since=${encodeURIComponent(checkpoint)}`)
      const ids = ((await res.json()) as { sessions: Array<{ id: string }> }).sessions.map(s => s.id)
      expect(ids).toContain(a)
      expect(ids).not.toContain(b)
    })
  })

  it("?since re-includes an idle session whose waitingOn changed, and only that one", async () => {
    await withServer(async (port, registry, src) => {
      const a = spawn(registry)
      const b = spawn(registry)
      const c = spawn(registry)
      await (await fetch(`http://127.0.0.1:${port}/sessions`)).text()

      const delta = async (): Promise<() => Promise<string[]>> => {
        const checkpoint = new Date(Date.now() + 5).toISOString()
        await new Promise(r => setTimeout(r, 10))
        return async () => {
          const res = await fetch(`http://127.0.0.1:${port}/sessions?since=${encodeURIComponent(checkpoint)}`)
          expect(res.status).toBe(200)
          return ((await res.json()) as { sessions: Array<{ id: string }> }).sessions.map(s => s.id)
        }
      }

      // A follow appears on `a`: only `a` comes back.
      let read = await delta()
      src.follows.push({ id: "fol_1", follower: a, selector: { sessionIds: [b] } })
      expect(await read()).toEqual([a])

      // No change: nothing comes back.
      read = await delta()
      expect(await read()).toEqual([])

      // The follow goes away: `a` comes back again, now with no waitingOn.
      read = await delta()
      src.follows.length = 0
      const ids = await read()
      expect(ids).toEqual([a])

      // A supervisor starts waiting on `c` (watchers moved, not lastActivityAt).
      read = await delta()
      registry.incWatchers(c, { event: "turn-end", since: new Date().toISOString() })
      expect(await read()).toEqual([c])
    })
  })
})
