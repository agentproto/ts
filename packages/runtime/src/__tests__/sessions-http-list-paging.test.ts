/** `GET /sessions` compression, cursor paging (walkable by `pageAll`) and `fields=` weight. */

import { afterEach, describe, expect, it } from "vitest"
import { createServer, get as httpGet } from "node:http"
import { gunzipSync } from "node:zlib"
import { pageAll } from "@agentproto/app-client/page-all"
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

/** Raw wire read: headers + undecoded body bytes (fetch would hide the encoding). */
function rawGet(port: number, path: string, acceptEncoding: string): Promise<{ headers: Record<string, unknown>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    httpGet({ host: "127.0.0.1", port, path, headers: { "accept-encoding": acceptEncoding } }, res => {
      const chunks: Buffer[] = []
      res.on("data", c => chunks.push(c as Buffer))
      res.on("end", () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }))
      res.on("error", reject)
    }).on("error", reject)
  })
}

describe("GET /sessions — compression, cursor, fields", () => {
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
    await run(port, registry)
  }

  function spawn(registry: ReturnType<typeof createSessionsRegistry>, n: number): string[] {
    const ids: string[] = []
    for (let i = 0; i < n; i++) {
      ids.push(
        registry.spawnAgent({
          workspaceSlug: "default",
          cwd: process.cwd(),
          agentSession: fakeAgentSession("agent"),
          adapterSlug: "fake",
        }).id,
      )
    }
    return ids
  }

  it("compresses the list (gzip, br) and leaves it identity without accept-encoding", async () => {
    await withServer(async (port, registry) => {
      spawn(registry, 20)
      const plain = await rawGet(port, "/sessions", "identity")
      expect(plain.headers["content-encoding"]).toBeUndefined()
      expect(plain.headers.vary).toMatch(/accept-encoding/i)
      expect(plain.headers.etag).toBeTruthy()

      const gz = await rawGet(port, "/sessions", "gzip")
      expect(gz.headers["content-encoding"]).toBe("gzip")
      expect(gz.headers.etag).toBe(plain.headers.etag)
      expect(gz.body.length).toBeLessThan(plain.body.length)
      expect(gunzipSync(gz.body).toString()).toBe(plain.body.toString())

      const br = await rawGet(port, "/sessions", "br, gzip")
      expect(br.headers["content-encoding"]).toBe("br")
    })
  })

  it("still 304s on a matching etag", async () => {
    await withServer(async (port, registry) => {
      spawn(registry, 3)
      const first = await rawGet(port, "/sessions", "gzip")
      const res = await fetch(`http://127.0.0.1:${port}/sessions`, {
        headers: { "if-none-match": String(first.headers.etag) },
      })
      expect(res.status).toBe(304)
    })
  })

  it("?limit returns nextCursor until the last page, and ?cursor resumes without overlap", async () => {
    await withServer(async (port, registry) => {
      const ids = spawn(registry, 7)
      const seen: string[] = []
      let cursor: string | undefined
      let pages = 0
      for (;;) {
        const qs = `limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`
        const body = (await (await fetch(`http://127.0.0.1:${port}/sessions?${qs}`)).json()) as {
          sessions: Array<{ id: string }>
          total: number
          nextCursor?: string
        }
        pages++
        expect(body.total).toBe(7)
        seen.push(...body.sessions.map(s => s.id))
        cursor = body.nextCursor
        if (!cursor) break
      }
      expect(pages).toBe(3)
      expect([...seen].sort()).toEqual([...ids].sort())
      expect(new Set(seen).size).toBe(7)
    })
  })

  it("no nextCursor when everything fits, and without ?limit the body is unchanged", async () => {
    await withServer(async (port, registry) => {
      spawn(registry, 2)
      const limited = (await (await fetch(`http://127.0.0.1:${port}/sessions?limit=5`)).json()) as Record<string, unknown>
      expect(limited.nextCursor).toBeUndefined()
      const all = (await (await fetch(`http://127.0.0.1:${port}/sessions`)).json()) as Record<string, unknown>
      expect(Object.keys(all)).toEqual(["sessions"])
    })
  })

  it("an unreadable cursor restarts from the first page", async () => {
    await withServer(async (port, registry) => {
      const ids = spawn(registry, 3)
      const body = (await (await fetch(`http://127.0.0.1:${port}/sessions?limit=10&cursor=garbage`)).json()) as {
        sessions: Array<{ id: string }>
      }
      expect(body.sessions.map(s => s.id).sort()).toEqual([...ids].sort())
    })
  })

  it("pageAll walks the route to the end", async () => {
    await withServer(async (port, registry) => {
      const ids = spawn(registry, 9)
      const call = async (_tool: string, args: Record<string, unknown>): Promise<unknown> => {
        const qs = new URLSearchParams()
        for (const [k, v] of Object.entries(args)) qs.set(k, String(v))
        const body = (await (await fetch(`http://127.0.0.1:${port}/sessions?${qs}`)).json()) as {
          sessions: unknown[]
          nextCursor?: string
          total?: number
        }
        return { items: body.sessions, nextCursor: body.nextCursor, total: body.total }
      }
      const rows = await pageAll<{ id: string }>(call, "sessions", { limit: 4 })
      expect(rows.map(r => r.id).sort()).toEqual([...ids].sort())
    })
  })

  it("?fields trims the row to the requested keys, far lighter than the default", async () => {
    await withServer(async (port, registry) => {
      spawn(registry, 5)
      const light = await rawGet(port, "/sessions?fields=id,status", "identity")
      const rows = JSON.parse(light.body.toString()).sessions as Array<Record<string, unknown>>
      expect(rows).toHaveLength(5)
      for (const row of rows) {
        expect(Object.keys(row).every(k => k === "id" || k === "status")).toBe(true)
        expect(row).not.toHaveProperty("outcome")
        expect(row).not.toHaveProperty("meta")
        expect(row).not.toHaveProperty("accessProfile")
      }
      const full = await rawGet(port, "/sessions", "identity")
      expect(light.body.length).toBeLessThan(full.body.length / 3)
    })
  })
})
