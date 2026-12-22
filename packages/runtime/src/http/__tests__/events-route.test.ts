import { EventEmitter } from "node:events"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { describe, expect, it, vi } from "vitest"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer } from "../http-server.js"
import { handleEvents, parseEventTypesFilter } from "../routes/events.js"
import { createRuntimeEvents, type RuntimeEvent, type RuntimeEvents } from "../../events.js"
import type { ConversationStore } from "../../conversations/conversations.js"
import type { HeartbeatRunner } from "../../automation/heartbeat.js"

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
  return { start() {}, stop() {}, async fireNow() {} }
}

async function mcpServerFactory() {
  return (await createMcpServer({ specs: [], name: "main", version: "0" })).server
}

const BEARER = "events-route-bearer"
const AT = "2026-01-01T00:00:00.000Z"

async function withServer(
  run: (ctx: { base: string; events: RuntimeEvents }) => Promise<void>,
): Promise<void> {
  const port = await freePort()
  const events = createRuntimeEvents()
  const http = await startHttpServer({
    port,
    auth: { mode: "bearer", token: BEARER },
    mcpServerFactory,
    conversations: noopConversations(),
    events,
    heartbeat: noopHeartbeat(),
    meta: { workspace: process.cwd(), registered: [] },
  })
  try {
    await run({ base: `http://127.0.0.1:${port}`, events })
  } finally {
    await http.stop()
  }
}

async function withSse(
  base: string,
  path: string,
  run: (stream: { getSeen: () => string; readUntil: (needle: string) => Promise<void> }) => Promise<void>,
  headers: Record<string, string> = {},
): Promise<void> {
  const ac = new AbortController()
  const res = await fetch(`${base}${path}`, { headers, signal: ac.signal })
  expect(res.status).toBe(200)
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  let seen = ""
  const readUntil = async (needle: string): Promise<void> => {
    while (!seen.includes(needle)) {
      const { value, done } = await reader.read()
      if (done) throw new Error(`SSE stream ended before ${JSON.stringify(needle)}`)
      seen += dec.decode(value, { stream: true })
    }
  }
  try {
    await readUntil(": connected\n\n")
    await run({ getSeen: () => seen, readUntil })
  } finally {
    ac.abort()
    await reader.cancel().catch(() => {})
  }
}

const remoteLog: RuntimeEvent = { type: "remote-log", at: AT, line: "noise" }
const sessionState: RuntimeEvent = {
  type: "session.state",
  at: AT,
  sessionId: "s1",
  busy: true,
}
const approvalRequested: RuntimeEvent = {
  type: "approval.requested",
  at: AT,
  approvalId: "a1",
  kind: "test",
}

describe("parseEventTypesFilter", () => {
  it("accepts every frame when the parameter is absent or empty", () => {
    expect(parseEventTypesFilter(null)).toBeUndefined()
    expect(parseEventTypesFilter("")).toBeUndefined()
  })

  it("treats entries ending in '.' or ':' as prefixes", () => {
    const session = parseEventTypesFilter("session.")!
    expect(session(sessionState)).toBe(true)
    expect(session(remoteLog)).toBe(false)

    const config = parseEventTypesFilter("config:")!
    expect(
      config({
        type: "config:changed",
        at: AT,
        keys: ["model"],
        applied: "hot",
      }),
    ).toBe(true)
    expect(config(remoteLog)).toBe(false)
  })

  it("treats other entries as exact types and accepts a comma-separated list", () => {
    const exact = parseEventTypesFilter("session.state")!
    expect(exact(sessionState)).toBe(true)
    expect(exact(remoteLog)).toBe(false)
    expect(parseEventTypesFilter("session")!(sessionState)).toBe(false)

    const list = parseEventTypesFilter("session., approval.requested")!
    expect(list(sessionState)).toBe(true)
    expect(list(approvalRequested)).toBe(true)
    expect(list(remoteLog)).toBe(false)
  })

  it("matches nothing for an unknown entry and never throws", () => {
    expect(parseEventTypesFilter("nope.")!(sessionState)).toBe(false)
    expect(parseEventTypesFilter("session.unknown")!(sessionState)).toBe(false)
  })
})

describe("GET /events?types=", () => {
  it("delivers a session.state frame to a types=session. subscriber and never a remote-log frame", async () => {
    await withServer(async ({ base, events }) => {
      await withSse(base, "/events?types=session.", async ({ getSeen, readUntil }) => {
        // Emit the excluded frame first: on an unfiltered stream it would
        // precede session.state in the same ordered byte stream.
        events.emit({ type: "remote-log", at: AT, line: "noise" })
        events.emit({ type: "session.state", at: AT, sessionId: "s1", busy: true })
        await readUntil(`"type":"session.state"`)
        expect(getSeen()).not.toContain(`"type":"remote-log"`)
      })
    })
  })

  it("still delivers every frame when no types parameter is given", async () => {
    await withServer(async ({ base, events }) => {
      await withSse(base, "/events", async ({ getSeen, readUntil }) => {
        events.emit({ type: "remote-log", at: AT, line: "noise" })
        events.emit({ type: "session.state", at: AT, sessionId: "s1", busy: true })
        await readUntil(`"type":"session.state"`)
        expect(getSeen()).toContain(`"type":"remote-log"`)
        expect(getSeen()).toContain(`"type":"session.state"`)
      })
    })
  })

  it("keeps the stream open and matches nothing for an unknown type", async () => {
    await withServer(async ({ base, events }) => {
      await withSse(base, "/events?types=nope.,session.", async ({ getSeen, readUntil }) => {
        events.emit({ type: "remote-log", at: AT, line: "noise" })
        events.emit({ type: "session.state", at: AT, sessionId: "s1", busy: true })
        await readUntil(`"type":"session.state"`)
        expect(getSeen()).not.toContain(`"type":"remote-log"`)
      })
    })
  })

  it("streams filtered frames when reached through a forwarded origin with the bearer", async () => {
    await withServer(async ({ base, events }) => {
      await withSse(
        base,
        "/events?types=session.",
        async ({ getSeen, readUntil }) => {
          events.emit({ type: "remote-log", at: AT, line: "noise" })
          events.emit({ type: "session.state", at: AT, sessionId: "s1", busy: true })
          await readUntil(`"type":"session.state"`)
          expect(getSeen()).not.toContain(`"type":"remote-log"`)
        },
        { "x-forwarded-for": "203.0.113.7", authorization: `Bearer ${BEARER}` },
      )
    })
  })

  it("answers 401 to an unauthorized forwarded request", async () => {
    await withServer(async ({ base }) => {
      const res = await fetch(`${base}/events?types=session.`, {
        headers: { "x-forwarded-for": "203.0.113.7" },
      })
      expect(res.status).toBe(401)
      expect(await res.json()).toMatchObject({ error: "tunnel_unauthorized" })
    })
  })
})

describe("handleEvents guard order", () => {
  function fakeExchange() {
    const req = Object.assign(new EventEmitter(), { url: "/events" }) as unknown as IncomingMessage
    let status: number | undefined
    let body: string | undefined
    const writes: string[] = []
    const res = {
      writeHead(code: number) {
        status = code
        return res
      },
      end(chunk?: string) {
        body = chunk
        return res
      },
      write(chunk: string) {
        writes.push(chunk)
        return true
      },
    } as unknown as ServerResponse
    return { req, res, writes, getStatus: () => status, getBody: () => body }
  }

  it("stops at the browser-origin guard before calling authorize", () => {
    const { req, res, writes, getStatus } = fakeExchange()
    const events = createRuntimeEvents()
    const onAny = vi.spyOn(events, "onAny")
    const authorize = vi.fn(() => true)
    handleEvents(req, res, {
      events,
      guardBrowserOrigin: (_req, res) => {
        res.writeHead(403)
        res.end(JSON.stringify({ error: "forbidden_origin" }))
        return true
      },
      authorize,
    })
    expect(getStatus()).toBe(403)
    expect(authorize).not.toHaveBeenCalled()
    expect(onAny).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })

  it("returns the 401 from authorize without subscribing or opening the stream", () => {
    const { req, res, writes, getStatus, getBody } = fakeExchange()
    const events = createRuntimeEvents()
    const onAny = vi.spyOn(events, "onAny")
    handleEvents(req, res, {
      events,
      guardBrowserOrigin: () => false,
      authorize: (_req, res) => {
        res.writeHead(401)
        res.end(JSON.stringify({ error: "unauthorized" }))
        return false
      },
    })
    expect(getStatus()).toBe(401)
    expect(getBody()).toContain("unauthorized")
    expect(onAny).not.toHaveBeenCalled()
    expect(writes).toEqual([])
  })
})
