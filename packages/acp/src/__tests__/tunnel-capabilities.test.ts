import { describe, it, expect, vi } from "vitest"
import { createTunnelServer } from "../tunnel/server.js"
import type { FrameSink } from "../tunnel/transport.js"
import type { TunnelFrame } from "../tunnel/frames.js"

/** A FrameSink that just records what the server sends — enough to assert the
 *  hello frame the daemon greets the host with on construction. */
function recordingSink(): { sink: FrameSink; sent: TunnelFrame[]; receive(frame: TunnelFrame): void } {
  const sent: TunnelFrame[] = []
  let open = true
  let onFrame: ((frame: TunnelFrame) => void) | undefined
  const sink: FrameSink = {
    send: frame => {
      sent.push(frame)
    },
    close: () => {
      open = false
    },
    onFrame: handler => {
      onFrame = handler
      return () => { onFrame = undefined }
    },
    onClose: () => () => {},
    get isOpen() {
      return open
    },
  }
  return { sink, sent, receive: frame => onFrame?.(frame) }
}

it("applies channel policy before dispatch and inspects a complete streamed request body", async () => {
  const { sink, sent, receive } = recordingSink()
  const refusal = { code: "refused", message: "This channel does not allow that action." }
  const authorize = vi.fn(() => null)
  const routeHttp = vi.fn(async () => Response.json({ error: refusal.code }, { status: 403 }))
  const server = createTunnelServer({
    sink, authorize, authorizeFrame: async () => refusal, routeHttp, httpUpstream: "http://host.invalid",
  })
  try {
    receive({ t: "spawn", execId: "command", command: "unused", args: [] })
    receive({ t: "spawn", execId: "terminal", command: "unused", args: [], pty: true })
    receive({ t: "ws_open", reqId: "ws", path: "/", upstream: "service" })
    receive({ t: "http_request", reqId: "http", method: "POST", path: "/mcp", bodyChunked: true })
    receive({ t: "http_request_chunk", reqId: "http", data: Buffer.from('{"name":').toString("base64") })
    expect(routeHttp).not.toHaveBeenCalled()
    receive({ t: "http_request_chunk", reqId: "http", data: Buffer.from('"tool"}').toString("base64"), end: true })
    await vi.waitFor(() => expect(sent).toEqual(expect.arrayContaining([
      expect.objectContaining({ t: "error", execId: "command", code: refusal.code }),
      expect.objectContaining({ t: "error", execId: "terminal", code: refusal.code }),
      expect.objectContaining({ t: "ws_open_ack", reqId: "ws", status: 403 }),
      expect.objectContaining({ t: "http_response", reqId: "http", status: 403 }),
    ])))
    expect(authorize).not.toHaveBeenCalled()
    expect(routeHttp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      method: "POST", path: "/mcp", body: new TextEncoder().encode('{"name":"tool"}'),
    }))
  } finally {
    await server.close()
  }
})

it("refuses an unsafe path before the headers are prepared", async () => {
  const { sink, sent, receive } = recordingSink()
  const httpInjectHeaders = vi.fn(() => ({}))
  const routeHttp = vi.fn(async () => undefined)
  for (const options of [{}, { routeHttp }]) {
    sent.length = 0
    const server = createTunnelServer({ sink, authorize: () => null, httpUpstream: "http://host.invalid", httpInjectHeaders, ...options })
    receive({ t: "http_request", reqId: "http", method: "GET", path: "health" })
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({
      t: "http_response", reqId: "http", status: 400, error: expect.objectContaining({ code: "invalid_path" }),
    })))
    await server.close()
  }
  expect(httpInjectHeaders).not.toHaveBeenCalled()
  expect(routeHttp).not.toHaveBeenCalled()
})

it("forwards in the same turn when the channel has no policy", async () => {
  const { sink, receive } = recordingSink()
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok"))
  const server = createTunnelServer({ sink, authorize: () => null, httpUpstream: "http://host.invalid" })
  try {
    receive({ t: "http_request", reqId: "http", method: "GET", path: "/health", headers: { "x-kept": "1" } })
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("http://host.invalid/health", expect.objectContaining({
      method: "GET", headers: { "x-kept": "1" },
    }))
    expect(fetchMock.mock.calls[0]?.[1]).not.toHaveProperty("redirect")
  } finally {
    fetchMock.mockRestore()
    await server.close()
  }
})

const helloOf = (sent: TunnelFrame[]) =>
  sent.find(f => f.t === "hello") as
    | Extract<TunnelFrame, { t: "hello" }>
    | undefined

describe("tunnel hello capability announce", () => {
  it("announces the daemon's tools in the hello frame", () => {
    const { sink, sent } = recordingSink()
    createTunnelServer({
      sink,
      authorize: req => req,
      tools: ["claude", "codex", "browser"],
    })
    const hello = helloOf(sent)
    expect(hello).toBeDefined()
    expect(hello?.capabilities.tools).toEqual(["claude", "codex", "browser"])
  })

  it("omits tools when none are advertised (older-daemon parity)", () => {
    const { sink, sent } = recordingSink()
    createTunnelServer({ sink, authorize: req => req })
    const hello = helloOf(sent)
    expect(hello).toBeDefined()
    expect(hello?.capabilities.tools).toBeUndefined()
    // pty/wsForward still present — the announce is purely additive.
    expect(hello?.capabilities.pty).toBe(false)
  })
})
