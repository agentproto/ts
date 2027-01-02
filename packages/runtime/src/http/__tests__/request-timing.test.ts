/**
 * Opt-in HTTP request timing: route templating, sampling, line formatting,
 * the event-loop delay reader, and the `res.finish` wiring.
 */
import { describe, it, expect, vi } from "vitest"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import {
  createEventLoopDelayReader,
  createRequestTiming,
  createRequestTimingSampler,
  emitForwardedRequestDiagnostic,
  formatRequestTimingLine,
  openRequestAges,
  openRequestCounts,
  readRequestTimingConfig,
  routeTemplate,
  type RequestTimingOptions,
} from "../request-timing.js"

type Env = Record<string, string | undefined>

function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
}

async function withTimingServer(
  options: RequestTimingOptions,
  handler: (req: IncomingMessage, res: ServerResponse, timing: ReturnType<typeof createRequestTiming>) => void,
  request: (base: string) => Promise<void>,
): Promise<{ lines: string[]; started: boolean[] }> {
  const lines: string[] = []
  const started: boolean[] = []
  const timing = createRequestTiming({
    ...options,
    log: line => lines.push(line),
  })
  const server = createServer((req, res) => {
    const finish = timing.start(req, res)
    started.push(finish !== undefined)
    if (finish) res.once("finish", finish)
    handler(req, res, timing)
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("expected a TCP address")
  try {
    await request(`http://127.0.0.1:${address.port}`)
    await new Promise<void>(resolve => setImmediate(resolve))
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    timing.close()
  }
  return { lines, started }
}

describe("request timing config", () => {
  it("is off by default", () => {
    expect(readRequestTimingConfig({})).toEqual({ enabled: false, sampleRate: 0 })
    expect(readRequestTimingConfig({ AGENTPROTO_REQUEST_TIMING: "0" })).toEqual({
      enabled: false,
      sampleRate: 0,
    })
  })

  it("defaults the sample rate to 1 when the flag is on", () => {
    expect(readRequestTimingConfig({ AGENTPROTO_REQUEST_TIMING: "1" })).toEqual({
      enabled: true,
      sampleRate: 1,
    })
  })

  it("reads and clamps a configured sample rate", () => {
    expect(
      readRequestTimingConfig({
        AGENTPROTO_REQUEST_TIMING: "1",
        AGENTPROTO_REQUEST_TIMING_SAMPLE: "0.1",
      }),
    ).toEqual({ enabled: true, sampleRate: 0.1 })
    expect(
      readRequestTimingConfig({
        AGENTPROTO_REQUEST_TIMING: "1",
        AGENTPROTO_REQUEST_TIMING_SAMPLE: "2",
      }).sampleRate,
    ).toBe(1)
    expect(
      readRequestTimingConfig({
        AGENTPROTO_REQUEST_TIMING: "1",
        AGENTPROTO_REQUEST_TIMING_SAMPLE: "not-a-number",
      }).sampleRate,
    ).toBe(0)
  })
})

describe("routeTemplate", () => {
  it("drops the query string and replaces ids with :id", () => {
    expect(routeTemplate("/sessions/sess_a123/stream?token=secret&x=1")).toBe(
      "/sessions/:id/stream",
    )
    expect(routeTemplate("/health?probe=1")).toBe("/health")
    expect(routeTemplate("/approvals/s1/decision/telegram")).toBe(
      "/approvals/:id/decision/:id",
    )
    expect(routeTemplate("/mcp/caller/sess_a?callerSessionId=sess_a")).toBe(
      "/mcp/caller/:id",
    )
  })

  it("does not leak an id even when its shape looks like a route word", () => {
    expect(routeTemplate("/sessions/s1")).toBe("/sessions/:id")
    expect(routeTemplate("/sessions/abc")).toBe("/sessions/:id")
    expect(routeTemplate("/apps/my.app/ui")).toBe("/apps/:id/ui")
    expect(routeTemplate("/mcp/events/raw-secret-token")).toBe("/mcp/events/:id")
  })

  it("caps an arbitrarily long templated route", () => {
    const long = `/sessions/${Array.from({ length: 200 }, () => "sess_a/stream").join("/")}`
    const templated = routeTemplate(long)
    expect(templated.length).toBeLessThanOrEqual(256)
    expect(templated).not.toContain("sess_a")
  })
})

describe("formatRequestTimingLine", () => {
  it("prints the sampled fields without a query string or a session id", () => {
    const line = formatRequestTimingLine({
      method: "GET",
      route: "/sessions/sess_a123/stream?token=topsecret",
      status: 200,
      durationMs: 12.34,
      responseBytes: 456,
      loopP50Ms: 1.24,
      loopMaxMs: 8.36,
    })
    expect(line).toContain("method=GET")
    expect(line).toContain("route=/sessions/:id/stream")
    expect(line).toContain("status=200")
    expect(line).toContain("duration_ms=12.3")
    expect(line).toContain("response_bytes=456")
    expect(line).toContain("loop_p50_ms=1.2")
    expect(line).toContain("loop_max_ms=8.4")
    expect(line).not.toContain("topsecret")
    expect(line).not.toContain("token=")
    expect(line).not.toContain("sess_a123")
  })

  it("keeps an mcp:<tool> route and sanitizes the tool name", () => {
    expect(
      formatRequestTimingLine({
        method: "POST",
        route: "mcp:agent_start",
        status: 200,
        durationMs: 1,
        responseBytes: 2,
        loopP50Ms: 0,
        loopMaxMs: 0,
      }),
    ).toContain("route=mcp:agent_start")
    const line = formatRequestTimingLine({
      method: "POST",
      route: "mcp:bad tool\ninjected",
      status: 200,
      durationMs: 1,
      responseBytes: 2,
      loopP50Ms: 0,
      loopMaxMs: 0,
    })
    expect(line).not.toContain("\n")
    expect(line).toContain("route=mcp:bad_tool_injected")
  })
})

describe("createRequestTimingSampler", () => {
  it("returns true at rate 1 and false at rate 0", () => {
    const always = createRequestTimingSampler(1, () => 0.99)
    const never = createRequestTimingSampler(0, () => 0)
    for (let i = 0; i < 20; i++) {
      expect(always.sample()).toBe(true)
      expect(never.sample()).toBe(false)
    }
  })

  it("keeps about one request in ten at rate 0.1 under a seeded random source", () => {
    const sampler = createRequestTimingSampler(0.1, seededRandom(42))
    let hits = 0
    const total = 10_000
    for (let i = 0; i < total; i++) {
      if (sampler.sample()) hits++
    }
    expect(hits).toBeGreaterThan(850)
    expect(hits).toBeLessThan(1150)
  })
})

describe("createEventLoopDelayReader", () => {
  it("reads finite non-negative p50/max and closes idempotently", () => {
    const reader = createEventLoopDelayReader({ intervalMs: 0 })
    const sample = reader.read()
    expect(sample.p50Ms).toBeGreaterThanOrEqual(0)
    expect(sample.maxMs).toBeGreaterThanOrEqual(0)
    expect(Number.isFinite(sample.p50Ms)).toBe(true)
    expect(Number.isFinite(sample.maxMs)).toBe(true)
    reader.close()
    reader.close()
  })
})

describe("request timing server wiring", () => {
  const envOn: Env = { AGENTPROTO_REQUEST_TIMING: "1" }

  it("emits nothing when the flag is off", async () => {
    const { lines, started } = await withTimingServer(
      { env: {} },
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true }))
      },
      async base => {
        const response = await fetch(`${base}/sessions/sess_a123?token=secret`)
        expect(response.status).toBe(200)
        await response.text()
      },
    )
    expect(started).toEqual([false])
    expect(lines).toEqual([])
  })

  it("short-circuits a sample rate of 0 without a reader or any line", async () => {
    const { lines, started } = await withTimingServer(
      {
        env: {
          AGENTPROTO_REQUEST_TIMING: "1",
          AGENTPROTO_REQUEST_TIMING_SAMPLE: "0",
        },
      },
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true }))
      },
      async base => {
        const response = await fetch(`${base}/health`)
        expect(response.status).toBe(200)
        await response.text()
      },
    )
    expect(started).toEqual([false])
    expect(lines).toEqual([])
  })

  it("emits one line per sampled request with status, bytes, duration and loop delay", async () => {
    const { lines, started } = await withTimingServer(
      { env: envOn },
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true }))
      },
      async base => {
        const response = await fetch(`${base}/sessions/sess_a123/stream?token=secret`)
        expect(response.status).toBe(200)
        await response.text()
      },
    )
    expect(started).toEqual([true])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("method=GET")
    expect(lines[0]).toContain("route=/sessions/:id/stream")
    expect(lines[0]).toContain("status=200")
    expect(lines[0]).toContain("response_bytes=11")
    expect(lines[0]).toMatch(/duration_ms=\d+\.\d/)
    expect(lines[0]).toMatch(/loop_p50_ms=\d+\.\d/)
    expect(lines[0]).toMatch(/loop_max_ms=\d+\.\d/)
    expect(lines[0]).not.toContain("secret")
    expect(lines[0]).not.toContain("sess_a123")
  })

  it("counts streamed response bytes across write chunks without double-counting", async () => {
    const { lines } = await withTimingServer(
      { env: envOn },
      (_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" })
        res.write("abc")
        res.write("é", "utf8")
        res.write(Buffer.from("def"))
        res.end("!")
      },
      async base => {
        const response = await fetch(`${base}/health`)
        expect(response.status).toBe(200)
        expect(await response.text()).toBe("abcédef!")
      },
    )
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("response_bytes=9")
  })

  it("logs mcp:<tool> when the parsed body is a tools/call and falls back to /mcp", async () => {
    const { lines } = await withTimingServer(
      { env: envOn },
      (_req, res, timing) => {
        timing.noteParsedBody(res.req, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "agent_start", arguments: {} },
        })
        res.writeHead(200, { "content-type": "application/json" })
        res.end("{}")
      },
      async base => {
        const response = await fetch(`${base}/mcp?callerSessionId=sess_a123`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        })
        expect(response.status).toBe(200)
        await response.text()
      },
    )
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("method=POST")
    expect(lines[0]).toContain("route=mcp:agent_start")
    expect(lines[0]).not.toContain("sess_a123")
  })

  it("logs the templated /mcp route when the parsed body is not a tools/call", async () => {
    const { lines } = await withTimingServer(
      { env: envOn },
      (_req, res, timing) => {
        timing.noteParsedBody(res.req, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        })
        res.writeHead(200, { "content-type": "application/json" })
        res.end("{}")
      },
      async base => {
        const response = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
        expect(response.status).toBe(200)
        await response.text()
      },
    )
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("route=/mcp")
  })
})

describe("emitForwardedRequestDiagnostic", () => {
  it("keeps the forwarded-request diagnostic as a route label without ids or query", () => {
    const events: Array<{ type: string; at: string; line: string }> = []
    emitForwardedRequestDiagnostic(
      {
        method: "GET",
        headers: {
          "x-forwarded-for": "203.0.113.7",
          host: "example.com",
        },
      },
      "/sessions/s1?token=secret",
      { emit: event => events.push(event) },
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: "remote-log" })
    expect(events[0]?.line).toBe(
      "[http-in] GET /sessions/:id host=example.com xff=203.0.113.7",
    )
    expect(events[0]?.line).not.toContain("s1")
    expect(events[0]?.line).not.toContain("secret")
  })

  it("stays quiet for loopback requests without XFF", () => {
    const events: Array<{ type: string }> = []
    emitForwardedRequestDiagnostic({ method: "GET", headers: {} }, "/health", {
      emit: event => events.push(event),
    })
    expect(events).toEqual([])
  })
})

describe("routeTemplate of the owner opening", () => {
  it("keeps the words of its routes and hides the app id", () => {
    expect(routeTemplate("/apps/@acme/notes/open/telegram/exchange")).toBe("/apps/:id/:id/open/:id/exchange")
    expect(routeTemplate("/apps/@acme/notes/open/telegram/key")).toBe("/apps/:id/:id/open/:id/key")
  })
})

describe("slow request logging", () => {
  it.each([
    { ms: 1000, registered: false, expected: [] },
    { ms: 1001, registered: false, expected: ["[slow-request] route=/mcp/:id duration_ms=1001.0"] },
    { ms: 1001, registered: true, expected: ["[slow-request] route=mcp:usage_rollup duration_ms=1001.0"] },
  ])("logs only the safe route and duration for $ms ms (registered=$registered)", async ({ ms, registered, expected }) => {
    let now = 0
    const { lines } = await withTimingServer(
      { env: {}, nowMs: () => now, slowRequests: true },
      (req, res, timing) => {
        timing.noteParsedBody(req, {
          method: "tools/call",
          params: { name: registered ? "usage_rollup" : "private-token", arguments: { secret: "private" } },
        }, name => name === "usage_rollup")
        now = ms
        res.end("private response")
      },
      async base => {
        const response = await fetch(`${base}/mcp/private-path?token=private-query`)
        await response.text()
      },
    )
    expect(lines).toEqual(expected)
  })
})

it.each([
  { method: "GET", contentType: "text/event-stream; charset=utf-8", streaming: false, logged: false },
  { method: "GET", contentType: "multipart/x-mixed-replace; boundary=frame", streaming: false, logged: false },
  { method: "POST", contentType: "text/event-stream", streaming: true, logged: false },
  { method: "POST", contentType: "text/event-stream", streaming: false, logged: true },
])("handles $method $contentType (explicit stream=$streaming)", async ({ method, contentType, streaming, logged }) => {
  let now = 0
  const { lines } = await withTimingServer(
    { env: {}, nowMs: () => now, slowRequests: true },
    (req, res, timing) => {
      if (streaming) timing.noteStream(req)
      now = 1001
      res.setHeader("Content-Type", contentType)
      res.end()
    },
    async base => {
      await fetch(`${base}/mcp`, { method })
    },
  )
  expect(lines).toEqual(logged ? ["[slow-request] route=/mcp duration_ms=1001.0"] : [])
})

it("counts a request as open until its response closes", async () => {
  let during: Record<string, number> = {}
  await withTimingServer(
    { env: {}, slowRequests: true },
    (_req, res) => {
      during = openRequestCounts()
      res.end()
    },
    async base => {
      await (await fetch(`${base}/sessions/private-id?token=private`)).text()
      await vi.waitFor(() => expect(openRequestCounts()).toEqual({}))
    },
  )
  expect(during).toEqual({ "/sessions/:id": 1 })
})

it.each([
  { contentType: "application/json", expected: { "/sessions/:id": 90 } },
  { contentType: "text/event-stream", expected: {} },
])("ages the oldest open request of a route, streams aside ($contentType)", async ({ contentType, expected }) => {
  let during: Record<string, number> = {}
  let now = 0
  await withTimingServer(
    { env: {}, nowMs: () => now, slowRequests: true },
    (_req, res) => {
      res.setHeader("Content-Type", contentType)
      now = 60_000
      during = openRequestAges(10, 90_000)
      res.end()
    },
    async base => {
      await (await fetch(`${base}/sessions/private-id?token=private`)).text()
    },
  )
  expect(during).toEqual(expected)
})

it.each([
  { ms: 1001, contentType: undefined, expected: ["[slow-request] route=/sessions/:id duration_ms=1001.0 aborted=true"] },
  { ms: 1000, contentType: undefined, expected: [] },
  { ms: 1001, contentType: "text/event-stream", expected: [] },
])("logs a slow request its client gave up on ($ms ms, $contentType)", async ({ ms, contentType, expected }) => {
  let now = 0
  const { lines } = await withTimingServer(
    { env: {}, nowMs: () => now, slowRequests: true },
    (_req, res) => {
      now = ms
      if (contentType) res.setHeader("Content-Type", contentType)
      res.write("partial")
    },
    async base => {
      const client = new AbortController()
      await fetch(`${base}/sessions/private-id?token=private-query`, { signal: client.signal })
      client.abort()
      await vi.waitFor(() => expect(openRequestCounts()).toEqual({}))
    },
  )
  expect(lines).toEqual(expected)
})

it.each([
  { registered: true, expected: { "mcp:usage_rollup": 1 } },
  { registered: false, expected: { "/mcp/:id": 1 } },
])("names an open tool call only when the tool is registered ($registered)", async ({ registered, expected }) => {
  let during: Record<string, number> = {}
  await withTimingServer(
    { env: {}, slowRequests: true },
    (req, res, timing) => {
      timing.noteParsedBody(req, {
        method: "tools/call",
        params: { name: registered ? "usage_rollup" : "private-token", arguments: { secret: "private" } },
      }, name => name === "usage_rollup")
      during = openRequestCounts()
      res.end()
    },
    async base => {
      await (await fetch(`${base}/mcp/private-path?token=private-query`)).text()
    },
  )
  expect(during).toEqual(expected)
})
