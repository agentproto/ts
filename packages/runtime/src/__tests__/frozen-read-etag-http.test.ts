/**
 * ETag / 304 / compression on the read routes that still live in the frozen
 * http-server file (plus the approvals route module): GET /sessions/:id,
 * /sessions/:id/queue, /sessions/:id/capabilities, /sessions/:id/usage,
 * /activities, /user-presets and /approvals.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { createServer, get as httpGet } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { brotliDecompressSync } from "node:zlib"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer } from "../http/http-server.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import type { SessionsRegistry } from "../sessions/sessions.js"
import { createRuntimeEvents } from "../events.js"
import type { ConversationStore } from "../conversations/conversations.js"
import type { HeartbeatRunner } from "../automation/heartbeat.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import type { ActivityProjector } from "../orchestration/activities.js"
import type { ActivityRecord } from "../orchestration/activity-projection.js"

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

function agentSession(): AgentSessionLike {
  return {
    sessionId: "sess_a",
    async *send(): AsyncIterable<never> {
      await new Promise(() => {})
    },
    async cancel() {},
    async close() {},
  }
}

const activity: ActivityRecord = {
  id: "turn:sess_a:1",
  kind: "turn",
  sessionId: "sess_a",
  sourceRef: "sess_a",
  source: "session",
  title: "turn 1",
  startedAt: "2026-01-01T00:00:00.000Z",
  state: "active",
}

interface Harness {
  base: string
  port: number
  registry: SessionsRegistry
  sessionId: string
  engine: ApprovalsEngine
}

async function withServer(run: (h: Harness) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "frozen-read-etag-"))
  const priorHome = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = join(dir, "home")
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(dir, "sessions") })
  const bus = createSessionEventBus()
  const engine = createApprovalsEngine({ homeDir: join(dir, "approvals"), sessionEvents: bus })
  const projector: ActivityProjector = {
    list: () => [activity],
    wait: async () => null,
    dispose() {},
  }
  const sessionId = registry.spawnAgent({
    workspaceSlug: "default",
    cwd: process.cwd(),
    agentSession: agentSession(),
    adapterSlug: "fake",
  }).id
  engine.request({ kind: "send", title: "test approval", preview: {}, payload: {} }, { operator: true })
  const port = await freePort()
  const http = await startHttpServer({
    port,
    auth: { mode: "none" },
    mcpServerFactory: async () =>
      (await createMcpServer({ specs: [], name: "main", version: "0" })).server,
    conversations: noopConversations(),
    events: createRuntimeEvents(),
    heartbeat: noopHeartbeat(),
    sessions: registry,
    activityProjector: projector,
    approvals: engine,
    approvalsWebOrigins: [],
    meta: { workspace: process.cwd(), registered: [] },
  })
  try {
    await run({ base: `http://127.0.0.1:${port}`, port, registry, sessionId, engine })
  } finally {
    await http.stop()
    registry.shutdown()
    engine.dispose()
    if (priorHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = priorHome
    rmSync(dir, { recursive: true, force: true })
  }
}

function rawGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ headers: Record<string, unknown>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    httpGet({ host: "127.0.0.1", port, path, headers }, res => {
      const chunks: Buffer[] = []
      res.on("data", chunk => chunks.push(chunk as Buffer))
      res.on("end", () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }))
      res.on("error", reject)
    }).on("error", reject)
  })
}

const ROUTES: ReadonlyArray<{
  label: string
  path: (h: Harness) => string
}> = [
  {
    label: "GET /sessions/:id",
    path: h => `/sessions/${h.sessionId}?fields=busy,awaitingInput,status`,
  },
  { label: "GET /sessions/:id/queue", path: h => `/sessions/${h.sessionId}/queue` },
  { label: "GET /sessions/:id/capabilities", path: h => `/sessions/${h.sessionId}/capabilities` },
  { label: "GET /sessions/:id/usage", path: h => `/sessions/${h.sessionId}/usage` },
  { label: "GET /activities", path: () => "/activities" },
  { label: "GET /user-presets", path: () => "/user-presets" },
  { label: "GET /approvals", path: () => "/approvals?status=pending" },
]

describe("ETag, 304 and compression on frozen read routes", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  for (const route of ROUTES) {
    it(`${route.label} carries an etag and answers a matching If-None-Match with 304 and an empty body`, async () => {
      await withServer(async h => {
        const url = `${h.base}${route.path(h)}`
        const first = await fetch(url)
        expect(first.status).toBe(200)
        const etag = first.headers.get("etag")
        expect(etag).toBeTruthy()
        expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/)
        await first.text()

        const second = await fetch(url, { headers: { "if-none-match": etag! } })
        expect(second.status).toBe(304)
        expect(second.headers.get("etag")).toBe(etag)
        expect(await second.text()).toBe("")
      })
    })
  }

  it("keeps the GET /sessions/:id?fields=busy,awaitingInput,status ETag stable across a second while the full body still carries volatile fields", async () => {
    await withServer(async h => {
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"))
      h.registry.pulseActivity(h.sessionId)

      const fieldsUrl = `${h.base}/sessions/${h.sessionId}?fields=busy,awaitingInput,status`
      const first = await fetch(fieldsUrl)
      expect(first.status).toBe(200)
      const etag1 = first.headers.get("etag")
      expect(etag1).toBeTruthy()
      await first.text()

      vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"))
      const second = await fetch(fieldsUrl)
      expect(second.status).toBe(200)
      expect(second.headers.get("etag")).toBe(etag1)
      await second.text()

      const full = await fetch(`${h.base}/sessions/${h.sessionId}`)
      expect(full.status).toBe(200)
      expect(full.headers.get("etag")).toBeTruthy()
      const body = (await full.json()) as Record<string, unknown>
      expect(body).toHaveProperty("secondsSinceLastActivity")
      expect(body).toHaveProperty("status")
    })
  })

  it("compresses a >1 KB GET /sessions/:id/capabilities body with br when accepted", async () => {
    await withServer(async h => {
      const desc = h.registry.get(h.sessionId)
      expect(desc).toBeTruthy()
      ;(desc as { availableCommands?: Array<{ name: string; description: string }> }).availableCommands =
        Array.from({ length: 120 }, (_, i) => ({
          name: `command-${i}`,
          description: `A long capability description number ${i} `.repeat(4),
        }))

      const path = `/sessions/${h.sessionId}/capabilities`
      const plain = await rawGet(h.port, path, { "accept-encoding": "identity" })
      expect(plain.headers["content-encoding"]).toBeUndefined()
      expect(plain.headers.etag).toMatch(/^"[A-Za-z0-9_-]+"$/)
      expect(plain.body.length).toBeGreaterThan(1024)

      const compressed = await rawGet(h.port, path, { "accept-encoding": "br" })
      expect(compressed.headers["content-encoding"]).toBe("br")
      expect(String(compressed.headers.vary)).toMatch(/accept-encoding/i)
      expect(compressed.headers.etag).toBe(plain.headers.etag)
      expect(JSON.parse(brotliDecompressSync(compressed.body).toString("utf8"))).toEqual(
        JSON.parse(plain.body.toString("utf8")),
      )
    })
  })
})
