/** `GET /health` gives only `status` and `version` to a request that is not proven local and presents no token. */

import { describe, expect, it } from "vitest"
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

import { handleHealth } from "../http/routes/health.js"
import { startHttpServer, type RuntimeHttpServerOptions } from "../http/http-server.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { createRuntimeEvents } from "../events.js"

function run(detailed: boolean | undefined): Record<string, unknown> {
  let body = ""
  const res = { writeHead: () => {}, end: (b: string) => { body = b } } as unknown as ServerResponse
  const meta = { workspace: "/some/workspace", registered: [], version: "1.2.3" }
  const ctx = { startedAt: Date.now(), instanceId: "i-1" }
  if (detailed === undefined) handleHealth({} as IncomingMessage, res, meta, ctx)
  else handleHealth({} as IncomingMessage, res, meta, ctx, detailed)
  return JSON.parse(body) as Record<string, unknown>
}

describe("GET /health detail", () => {
  it("returns only status and version when not detailed", () => {
    const body = run(false)
    expect(Object.keys(body).sort()).toEqual(["status", "version"])
    expect(body.version).toBe("1.2.3")
  })

  it("keeps the full detail for local or token-authenticated requests", () => {
    for (const body of [run(true), run(undefined)]) {
      expect(body.pid).toBe(process.pid)
      expect(body.workspace).toBe("/some/workspace")
      expect(body.instanceId).toBe("i-1")
      expect(typeof body.path === "string" || body.path === null).toBe(true)
    }
  })
})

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

interface HealthResponse {
  status: number
  body: Record<string, unknown>
}

function getHealth(port: number, path: string, headers: Record<string, string> = {}): Promise<HealthResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: "GET", headers },
      res => {
        let raw = ""
        res.setEncoding("utf8")
        res.on("data", chunk => { raw += chunk })
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) as Record<string, unknown> })
        })
      },
    )
    req.on("error", reject)
    req.end()
  })
}

async function withServer(
  opts: { auth?: RuntimeHttpServerOptions["auth"]; token?: string },
  fn: (port: number) => Promise<void>,
): Promise<void> {
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: opts.auth ?? { mode: "none" },
    ...(opts.token !== undefined ? { token: opts.token } : {}),
    mcpServerFactory: async () => {
      const { createMcpServer } = await import("@agentproto/mcp-server")
      return (await createMcpServer({ specs: [], name: "main", version: "0" })).server
    },
    conversations: noopConversations(),
    events: createRuntimeEvents(),
    heartbeat: noopHeartbeat(),
    meta: { workspace: "/some/workspace", registered: [], version: "1.2.3" },
  } as unknown as RuntimeHttpServerOptions)
  try {
    await fn(port)
  } finally {
    await http.stop()
  }
}

const MINIMAL_KEYS = ["status", "version"]
const isMinimal = (body: Record<string, unknown>): boolean =>
  Object.keys(body).sort().join(",") === MINIMAL_KEYS.join(",")
const isFull = (body: Record<string, unknown>): boolean =>
  body.pid === process.pid && body.workspace === "/some/workspace" && typeof body.instanceId === "string"

describe("GET /health detail decision at the HTTP server", () => {
  it("non-loopback anonymous (forwarded) gets the minimal body", async () => {
    await withServer({}, async port => {
      const res = await getHealth(port, "/health", { "x-forwarded-for": "203.0.113.5" })
      expect(res.status).toBe(200)
      expect(isMinimal(res.body)).toBe(true)
      expect(res.body.version).toBe("1.2.3")
    })
  })

  it("loopback with loopback Host gets the full body", async () => {
    await withServer({}, async port => {
      const res = await getHealth(port, "/health", { host: `127.0.0.1:${port}` })
      expect(res.status).toBe(200)
      expect(isFull(res.body)).toBe(true)
    })
  })

  it("loopback with a foreign Origin gets the minimal body", async () => {
    await withServer({}, async port => {
      const res = await getHealth(port, "/health", { origin: "https://evil.example" })
      expect(res.status).toBe(200)
      expect(isMinimal(res.body)).toBe(true)
    })
  })

  it("loopback with a non-loopback Host (DNS rebinding) gets the minimal body", async () => {
    await withServer({}, async port => {
      const res = await getHealth(port, "/health", { host: `evil.example:${port}` })
      expect(res.status).toBe(200)
      expect(isMinimal(res.body)).toBe(true)
    })
  })

  it("tunnel bearer-authenticated request gets the full body (header and ?token=)", async () => {
    const bearer = "tunnel-secret"
    await withServer({ auth: { mode: "bearer", token: bearer } }, async port => {
      const viaHeader = await getHealth(port, "/health", {
        "x-forwarded-for": "203.0.113.5",
        authorization: `Bearer ${bearer}`,
      })
      expect(viaHeader.status).toBe(200)
      expect(isFull(viaHeader.body)).toBe(true)

      const viaQuery = await getHealth(port, `/health?token=${bearer}`, {
        "x-forwarded-for": "203.0.113.5",
      })
      expect(viaQuery.status).toBe(200)
      expect(isFull(viaQuery.body)).toBe(true)
    })
  })

  it("per-boot token-authenticated request gets the full body (header and ?token=)", async () => {
    const perBoot = "per-boot-secret"
    await withServer({ token: perBoot }, async port => {
      const viaHeader = await getHealth(port, "/health", {
        "x-forwarded-for": "203.0.113.5",
        authorization: `Bearer ${perBoot}`,
      })
      expect(viaHeader.status).toBe(200)
      expect(isFull(viaHeader.body)).toBe(true)

      const viaQuery = await getHealth(port, `/health?token=${perBoot}`, {
        "x-forwarded-for": "203.0.113.5",
      })
      expect(viaQuery.status).toBe(200)
      expect(isFull(viaQuery.body)).toBe(true)
    })
  })
})
