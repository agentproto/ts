import { describe, it, expect, afterEach, beforeEach, vi } from "vitest"
import { createServer, type Server, type IncomingHttpHeaders } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { generateIdentity } from "@agentproto/secrets/identity"
import type { E2eFrameSink, TunnelFrame } from "@agentproto/acp/tunnel"
import { createPairingRegistry, serveLoopbackHttp, type ServeLoopbackHttpOptions } from "../index.js"
import { FakeRendezvous, pairViaOffer } from "./fixtures.js"

interface Seen {
  path: string
  headers: IncomingHttpHeaders
}

describe("serveLoopbackHttp", () => {
  let tmp: string
  let upstream: Server
  let upstreamUrl: URL
  let seen: Seen[]
  const closers: Array<() => Promise<void>> = []

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "pairing-host-http-"))
    seen = []
    upstream = createServer((req, res) => {
      seen.push({ path: req.url ?? "", headers: req.headers })
      res.setHeader("content-type", "text/plain")
      res.end(`hello from ${req.url}`)
    })
    await new Promise<void>(r => upstream.listen(0, "127.0.0.1", r))
    upstreamUrl = new URL(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`)
  })
  afterEach(async () => {
    for (const c of closers.splice(0)) await c().catch(() => {})
    await new Promise<void>(r => upstream.close(() => r()))
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
  })

  async function pairedClient(opts: Partial<ServeLoopbackHttpOptions>) {
    const rv = new FakeRendezvous()
    const identity = await generateIdentity()
    const registry = createPairingRegistry({
      loadIdentity: async () => identity,
      pairingsPath: join(tmp, "pairings.json"),
      defaultRendezvousUrl: "ws://broker.invalid/v1",
      dial: rv.dial,
      serve: serveLoopbackHttp({ target: upstreamUrl, ...opts }),
      handshakeTimeoutMs: 5_000,
    })
    closers.push(() => registry.shutdown())
    const offer = await registry.createOffer({ ttlMs: 60_000 })
    const { client } = await pairViaOffer(rv, offer.url, "agent")
    closers.push(() => client.close())
    await client.ready()
    const [pending] = await registry.listPending()
    if (pending) await registry.confirmPending(pending.id)
    return client
  }

  it("forwards a request with the injected header, overriding the client's", async () => {
    const client = await pairedClient({
      injectHeaders: { authorization: "Bearer host-secret" },
      allowPaths: ["/mcp", "/api/*"],
    })
    const res = await client.forwardHttp({
      method: "GET",
      path: "/mcp?x=1",
      headers: { authorization: "Bearer client-supplied", "x-keep": "yes" },
    })
    expect(res.status).toBe(200)
    expect(res.body.toString()).toBe("hello from /mcp?x=1")
    expect(seen).toHaveLength(1)
    expect(seen[0]?.headers.authorization).toBe("Bearer host-secret")
    expect(seen[0]?.headers["x-keep"]).toBe("yes")

    const nested = await client.forwardHttp({ method: "GET", path: "/api/v1/things" })
    expect(nested.status).toBe(200)
  })

  it("refuses paths outside allowPaths without reaching the target", async () => {
    const client = await pairedClient({ allowPaths: ["/mcp"] })
    for (const path of ["/admin", "/mcp/extra", "/mcpx", "/mcp/%2e%2e/admin", "//evil"]) {
      const res = await client.forwardHttp({ method: "GET", path })
      expect(res.status, path).not.toBe(200)
    }
    const denied = await client.forwardHttp({ method: "GET", path: "/admin" })
    expect(denied.status).toBe(403)
    expect(seen).toHaveLength(0)

    const ok = await client.forwardHttp({ method: "GET", path: "/mcp" })
    expect(ok.status).toBe(200)
    expect(seen).toHaveLength(1)
  })

  it("refuses or drops malformed http_request frames and keeps serving", async () => {
    type Fake = {
      sink: E2eFrameSink
      sent: TunnelFrame[]
      deliver(frame: unknown): void
    }
    const fakeSink = (): Fake => {
      const sent: TunnelFrame[] = []
      let handler: ((frame: TunnelFrame) => void) | null = null
      const sink: E2eFrameSink = {
        isOpen: true,
        sentCount: 0,
        recvCount: 0,
        send: frame => sent.push(frame),
        close: () => {},
        onFrame: h => {
          handler = h
          return () => {}
        },
        onClose: () => () => {},
      }
      return { sink, sent, deliver: f => handler?.(f as TunnelFrame) }
    }
    const MISSING = Symbol("missing")

    for (const allowPaths of [["/mcp"], undefined] as const) {
      const fake = fakeSink()
      const handle = serveLoopbackHttp({
        target: upstreamUrl,
        ...(allowPaths ? { allowPaths } : {}),
      })(fake.sink, {} as never)
      try {
        fake.sent.length = 0
        const badPaths = [MISSING, null, 42, { a: 1 }]
        for (const [i, path] of badPaths.entries()) {
          const frame =
            path === MISSING
              ? { t: "http_request", reqId: `bad-path-${i}`, method: "GET" }
              : { t: "http_request", reqId: `bad-path-${i}`, method: "GET", path }
          expect(() => fake.deliver(frame)).not.toThrow()
          const reply = fake.sent.filter(f => f.t === "http_response" && f.reqId === `bad-path-${i}`)
          expect(reply, JSON.stringify(path)).toHaveLength(1)
          expect(reply[0]).toMatchObject({ status: 403, error: { code: "path_not_allowed" } })
        }
        fake.sent.length = 0

        const badReqIds = [MISSING, null, 42, { a: 1 }]
        for (const [i, reqId] of badReqIds.entries()) {
          const frame =
            reqId === MISSING
              ? { t: "http_request", method: "GET", path: "/mcp" }
              : { t: "http_request", reqId, method: "GET", path: "/mcp" }
          expect(() => fake.deliver(frame), `reqId-${i}`).not.toThrow()
          expect(() => fake.deliver({ t: "http_request_chunk", reqId, data: "", end: true })).not.toThrow()
        }
        expect(() => fake.deliver(null)).not.toThrow()
        expect(() => fake.deliver({ t: 42 })).not.toThrow()
        expect(fake.sent).toEqual([])

        const before = seen.length
        fake.deliver({ t: "http_request", reqId: "ok", method: "GET", path: "/mcp" })
        await vi.waitFor(() => {
          expect(
            fake.sent.some(f => f.t === "http_response" && f.reqId === "ok" && f.status === 200),
          ).toBe(true)
        })
        expect(seen.length).toBe(before + 1)
        expect(seen.at(-1)?.path).toBe("/mcp")
      } finally {
        await handle.close()
      }
    }
  })

  it("leaves string paths to the tunnel when allowPaths is unset, and refuses them when set", async () => {
    const fakeSink = () => {
      const sent: TunnelFrame[] = []
      let handler: ((frame: TunnelFrame) => void) | null = null
      const sink: E2eFrameSink = {
        isOpen: true,
        sentCount: 0,
        recvCount: 0,
        send: frame => sent.push(frame),
        close: () => {},
        onFrame: h => {
          handler = h
          return () => {}
        },
        onClose: () => () => {},
      }
      return { sink, sent, deliver: (frame: unknown) => handler?.(frame as TunnelFrame) }
    }
    const paths = ["/apps/%40scope%2Fapp/ui?x=%2F", "//x", "/a/%2e%2e/b"]

    // No allowPaths: exactly the tunnel server's own behaviour for every string path.
    const open = fakeSink()
    const openHandle = serveLoopbackHttp({ target: upstreamUrl })(open.sink, {} as never)
    try {
      open.sent.length = 0
      const before = seen.length
      for (const [i, path] of paths.entries()) {
        open.deliver({ t: "http_request", reqId: `open-${i}`, method: "GET", path })
      }
      await vi.waitFor(() => {
        const responses = open.sent.filter(f => f.t === "http_response")
        expect(responses.filter(f => f.reqId !== undefined)).toHaveLength(3)
      })
      const byId = new Map(
        open.sent
          .filter((f): f is Extract<TunnelFrame, { t: "http_response" }> => f.t === "http_response")
          .map(f => [f.reqId, f]),
      )
      expect(byId.get("open-0")).toMatchObject({ status: 200 })
      expect(byId.get("open-1")).toMatchObject({ status: 400, error: { code: "invalid_path" } })
      expect(byId.get("open-2")).toMatchObject({ status: 200 })
      expect(seen.length).toBe(before + 2)
      expect(seen[before]?.path).toBe("/apps/%40scope%2Fapp/ui?x=%2F")
      expect(seen[before + 1]?.path).toBe("/b")
    } finally {
      await openHandle.close()
    }

    // allowPaths set: the same strings are refused before reaching the target.
    const guarded = fakeSink()
    const guardedHandle = serveLoopbackHttp({ target: upstreamUrl, allowPaths: ["/apps/*"] })(
      guarded.sink,
      {} as never,
    )
    try {
      guarded.sent.length = 0
      for (const [i, path] of paths.entries()) {
        guarded.deliver({ t: "http_request", reqId: `set-${i}`, method: "GET", path })
      }
      await vi.waitFor(() => {
        expect(guarded.sent.filter(f => f.t === "http_response")).toHaveLength(3)
      })
      for (const [i, path] of paths.entries()) {
        const reply = guarded.sent.find(f => f.t === "http_response" && f.reqId === `set-${i}`)
        expect(reply, path).toMatchObject({ status: 403, error: { code: "path_not_allowed" } })
      }
    } finally {
      await guardedHandle.close()
    }
  })

  it("rejects a non-loopback or non-http target at construction", () => {
    expect(() => serveLoopbackHttp({ target: "http://example.com" })).toThrow(/loopback/)
    expect(() => serveLoopbackHttp({ target: "ftp://127.0.0.1" })).toThrow(/http/)
  })
})
