import { randomBytes } from "node:crypto"
import { gunzipSync } from "node:zlib"
import { describe, it, expect, vi, afterEach } from "vitest"
import { createTunnelServer } from "../tunnel/server.js"
import { decodeData } from "../tunnel/node-data.js"
import {
  TUNNEL_ACCEPT_GZIP_HEADER,
  TUNNEL_ENCODING_HEADER,
  type TunnelFrame,
} from "../tunnel/frames.js"
import type { FrameSink } from "../tunnel/transport.js"

function pairedSink() {
  const sent: TunnelFrame[] = []
  let onFrame: ((f: TunnelFrame) => void) | undefined
  const sink: FrameSink = {
    send: frame => void sent.push(frame),
    close: () => {},
    onFrame: handler => ((onFrame = handler), () => {}),
    onClose: () => () => {},
    isOpen: true,
  }
  return { sink, sent, push: (f: TunnelFrame) => onFrame?.(f) }
}

/** A large single-file page: highly compressible text. */
const PAGE = Buffer.from("<script>const a = 'tunnel';</script>\n".repeat(60_000))

function stubFetch(contentType: string, body: Buffer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      status: 200,
      headers: {
        forEach: (cb: (v: string, k: string) => void) => {
          cb(contentType, "content-type")
          // what node's fetch leaves behind after it inflated the body
          cb("gzip", "content-encoding")
        },
      },
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    })),
  )
}

async function request(headers: Record<string, string>) {
  const { sink, sent, push } = pairedSink()
  createTunnelServer({ sink, label: "t", httpUpstream: "http://127.0.0.1:1", authorize: r => r })
  push({ t: "http_request", reqId: "r1", method: "GET", path: "/ui/", headers })
  await vi.waitFor(() => {
    expect(sent.some(f => f.t === "http_response" || (f.t === "http_response_chunk" && f.end))).toBe(true)
  })
  const single = sent.find(f => f.t === "http_response") as Extract<TunnelFrame, { t: "http_response" }> | undefined
  const headFrame = sent.find(f => f.t === "http_response_head") as Extract<TunnelFrame, { t: "http_response_head" }> | undefined
  const head = single ?? headFrame!
  const chunks = sent.filter(f => f.t === "http_response_chunk") as Extract<TunnelFrame, { t: "http_response_chunk" }>[]
  const wire = single
    ? Buffer.from(decodeData(single.body ?? ""))
    : Buffer.concat(chunks.map(c => Buffer.from(decodeData(c.data ?? ""))))
  return { head, wire, sent }
}

afterEach(() => vi.unstubAllGlobals())

describe("tunnel gzip for large buffered responses", () => {
  it("advertises the capability in the hello", () => {
    const { sink, sent } = pairedSink()
    createTunnelServer({ sink, label: "t", authorize: r => r })
    const hello = sent.find(f => f.t === "hello") as Extract<TunnelFrame, { t: "hello" }>
    expect(hello.capabilities.httpResponseGzip).toBe(true)
  })

  it("gzips a large page for a client that opted in, and it inflates back intact", async () => {
    stubFetch("text/html", PAGE)
    const { head, wire } = await request({ [TUNNEL_ACCEPT_GZIP_HEADER]: "1" })
    expect(head.headers?.[TUNNEL_ENCODING_HEADER]).toBe("gzip")
    expect(wire.length).toBeLessThan(PAGE.length / 10)
    expect(gunzipSync(wire).equals(PAGE)).toBe(true)
  })

  it("sends the page as is when the client did not opt in", async () => {
    stubFetch("text/html", PAGE)
    const { head, wire } = await request({})
    expect(head.headers?.[TUNNEL_ENCODING_HEADER]).toBeUndefined()
    expect(wire.equals(PAGE)).toBe(true)
  })

  it("sends text as is when gzip would save less than 10 percent", async () => {
    // Random bytes as a text/html body: nothing to squeeze out of them.
    stubFetch("text/html", randomBytes(200_000))
    const { head, wire } = await request({ [TUNNEL_ACCEPT_GZIP_HEADER]: "1" })
    expect(head.headers?.[TUNNEL_ENCODING_HEADER]).toBeUndefined()
    expect(wire.length).toBe(200_000)
  })

  it("does not forward the opt-in header to the upstream", async () => {
    stubFetch("text/html", PAGE)
    await request({ [TUNNEL_ACCEPT_GZIP_HEADER]: "1", "x-keep": "yes" })
    const init = (vi.mocked(fetch).mock.calls[0]![1] ?? {}) as { headers: Record<string, string> }
    expect(Object.keys(init.headers).map(k => k.toLowerCase())).not.toContain(TUNNEL_ACCEPT_GZIP_HEADER)
    expect(init.headers["x-keep"]).toBe("yes")
  })

  it("does not compress a binary type", async () => {
    stubFetch("image/png", PAGE)
    const { head, wire } = await request({ [TUNNEL_ACCEPT_GZIP_HEADER]: "1" })
    expect(head.headers?.[TUNNEL_ENCODING_HEADER]).toBeUndefined()
    expect(wire.equals(PAGE)).toBe(true)
  })
})
