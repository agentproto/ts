import { EventEmitter } from "node:events"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { describe, expect, it, vi } from "vitest"
import { createMcpServer } from "@agentproto/mcp-server"

import { startHttpServer } from "../http-server.js"
import { handleEvents, parseEventTypesFilter } from "../routes/events.js"
import { eventsRingFor, formatEventsFrameId } from "../events-ring.js"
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

function dataFrames(seen: string): Array<Record<string, unknown>> {
  return [...seen.matchAll(/^data: (.+)$/gm)].map(m => JSON.parse(m[1]!) as Record<string, unknown>)
}

function idLines(seen: string): string[] {
  return [...seen.matchAll(/^id: (.+)$/gm)].map(m => m[1]!)
}

function firstFrameId(seen: string): string {
  const match = /^id: (\S+)$/m.exec(seen)
  if (!match) throw new Error(`no SSE id in ${JSON.stringify(seen)}`)
  return match[1]!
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

describe("GET /events cursor resume", () => {
  it("replays the frames after a known id in order and once, then goes live", async () => {
    await withServer(async ({ base, events }) => {
      let cursor = ""
      let epoch = 0
      await withSse(base, "/events", async ({ getSeen, readUntil }) => {
        events.emit({ type: "session.state", at: AT, sessionId: "s0", busy: true })
        await readUntil(`"sessionId":"s0"`)
        cursor = firstFrameId(getSeen())
        epoch = Number(cursor.split("-")[0])
      })

      events.emit({ type: "session.state", at: AT, sessionId: "s1", busy: true })
      events.emit(approvalRequested)

      await withSse(
        base,
        "/events",
        async ({ getSeen, readUntil }) => {
          await readUntil(`"approvalId":"a1"`)
          events.emit({ type: "session.state", at: AT, sessionId: "s2", busy: false })
          await readUntil(`"sessionId":"s2"`)
          const frames = dataFrames(getSeen())
          expect(
            frames.map(f => ("sessionId" in f ? f.sessionId : f.approvalId)),
          ).toEqual(["s1", "a1", "s2"])
          expect(idLines(getSeen())).toEqual([
            `${epoch}-2`,
            `${epoch}-3`,
            `${epoch}-4`,
          ])
          expect(getSeen()).not.toContain(`"sessionId":"s0"`)
          expect(getSeen()).not.toContain("keep-alive")
        },
        { "Last-Event-ID": cursor },
      )
    })
  })

  it("sends a gap frame first when the id is from another epoch", async () => {
    await withServer(async ({ base, events }) => {
      let otherEpochId = ""
      await withSse(base, "/events", async ({ getSeen, readUntil }) => {
        events.emit({ type: "session.state", at: AT, sessionId: "s0", busy: true })
        await readUntil(`"sessionId":"s0"`)
        const id = firstFrameId(getSeen())
        const [epoch, seq] = id.split("-")
        otherEpochId = `${Number(epoch) + 1}-${seq}`
      })

      await withSse(
        base,
        "/events",
        async ({ getSeen, readUntil }) => {
          await readUntil(`"type":"gap"`)
          events.emit({ type: "session.state", at: AT, sessionId: "s1", busy: true })
          await readUntil(`"sessionId":"s1"`)
          const frames = dataFrames(getSeen())
          expect(frames[0]).toMatchObject({ type: "gap", reason: "restart" })
          expect(typeof frames[0]!.at).toBe("string")
          expect(frames.slice(1).map(f => f.type)).toEqual(["session.state"])
          const gapBlock = getSeen()
            .split("\n\n")
            .find(block => block.includes(`"type":"gap"`))
          expect(gapBlock).toBeDefined()
          expect(gapBlock).not.toMatch(/^id:/m)
          expect(idLines(getSeen())).toHaveLength(1)
        },
        { "Last-Event-ID": otherEpochId },
      )
    })
  })

  it("accepts ?lastEventId= for clients that cannot set the header", async () => {
    await withServer(async ({ base, events }) => {
      let cursor = ""
      await withSse(base, "/events", async ({ getSeen, readUntil }) => {
        events.emit({ type: "session.state", at: AT, sessionId: "s0", busy: true })
        await readUntil(`"sessionId":"s0"`)
        cursor = firstFrameId(getSeen())
      })
      events.emit({ type: "session.state", at: AT, sessionId: "s1", busy: true })
      await withSse(
        base,
        `/events?lastEventId=${encodeURIComponent(cursor)}`,
        async ({ getSeen, readUntil }) => {
          await readUntil(`"sessionId":"s1"`)
          const frames = dataFrames(getSeen())
          expect(frames.map(f => f.sessionId)).toEqual(["s1"])
        },
      )
    })
  })

  it("delivers a frame emitted during replay exactly once, after the replayed frame", () => {
    const events = createRuntimeEvents()
    const ring = eventsRingFor(events)
    const s1: RuntimeEvent = { type: "session.state", at: AT, sessionId: "s1", busy: true }
    const s2: RuntimeEvent = { type: "session.state", at: AT, sessionId: "s2", busy: true }
    const s3: RuntimeEvent = { type: "session.state", at: AT, sessionId: "s3", busy: true }
    const s4: RuntimeEvent = { type: "session.state", at: AT, sessionId: "s4", busy: true }
    events.emit(s1)
    events.emit(s2)

    const req = Object.assign(new EventEmitter(), {
      url: "/events",
      headers: { "last-event-id": formatEventsFrameId(ring.epoch, 1) },
    }) as unknown as IncomingMessage
    const writes: string[] = []
    let emittedDuringReplay = false
    const res = {
      writeHead() {
        return res
      },
      write(chunk: string) {
        writes.push(chunk)
        if (!emittedDuringReplay && chunk.includes(`"sessionId":"s2"`)) {
          emittedDuringReplay = true
          events.emit(s3)
        }
        return true
      },
      end() {
        return res
      },
    } as unknown as ServerResponse
    handleEvents(req, res, {
      events,
      guardBrowserOrigin: () => false,
      authorize: () => true,
      keepAliveMs: 60_000,
    })
    events.emit(s4)
    req.emit("close")

    expect(emittedDuringReplay).toBe(true)
    const frames = dataFrames(writes.join(""))
    expect(frames.map(f => f.sessionId)).toEqual(["s2", "s3", "s4"])
    expect(frames.filter(f => f.sessionId === "s3")).toHaveLength(1)
    expect(idLines(writes.join(""))).toEqual([
      formatEventsFrameId(ring.epoch, 2),
      formatEventsFrameId(ring.epoch, 3),
      formatEventsFrameId(ring.epoch, 4),
    ])
  })

  it("applies the types filter to replayed frames", async () => {
    await withServer(async ({ base, events }) => {
      let cursor = ""
      await withSse(base, "/events", async ({ getSeen, readUntil }) => {
        events.emit({ type: "session.state", at: AT, sessionId: "s0", busy: true })
        await readUntil(`"sessionId":"s0"`)
        cursor = firstFrameId(getSeen())
      })
      events.emit({ type: "session.state", at: AT, sessionId: "s1", busy: true })
      events.emit(approvalRequested)
      events.emit({ type: "session.state", at: AT, sessionId: "s2", busy: false })
      await withSse(
        base,
        "/events?types=session.",
        async ({ getSeen, readUntil }) => {
          await readUntil(`"sessionId":"s2"`)
          const frames = dataFrames(getSeen())
          expect(frames.map(f => f.type)).toEqual(["session.state", "session.state"])
          expect(frames.map(f => f.sessionId)).toEqual(["s1", "s2"])
          expect(getSeen()).not.toContain("approval.requested")
        },
        { "Last-Event-ID": cursor },
      )
    })
  })

  it("does not store remote-log frames or emit an id line for them", async () => {
    await withServer(async ({ base, events }) => {
      let cursor = ""
      await withSse(base, "/events", async ({ getSeen, readUntil }) => {
        events.emit({ type: "session.state", at: AT, sessionId: "s0", busy: true })
        await readUntil(`"sessionId":"s0"`)
        cursor = firstFrameId(getSeen())
      })
      events.emit(remoteLog)
      events.emit(remoteLog)
      events.emit({ type: "session.state", at: AT, sessionId: "s1", busy: true })
      await withSse(
        base,
        "/events",
        async ({ getSeen, readUntil }) => {
          await readUntil(`"sessionId":"s1"`)
          const frames = dataFrames(getSeen())
          expect(frames.map(f => f.type)).toEqual(["session.state"])
          expect(getSeen()).not.toContain("remote-log")
          expect(idLines(getSeen())).toEqual([`${cursor.split("-")[0]}-2`])
        },
        { "Last-Event-ID": cursor },
      )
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
