/**
 * Test harness: a real local rendezvous broker, the real Node daemon side
 * (`createPairingRegistry` from @agentproto/runtime — node:crypto handshake and
 * `wrapE2E`, serving a real `createTunnelServer`), and a scripted HTTP
 * upstream behind it. The client under test only ever sees the broker URL.
 */

import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import WebSocket from "ws"
import { vi } from "vitest"
import { createTunnelServer, wrapWebSocket, type FrameSink } from "@agentproto/acp/tunnel"
import { generateIdentity } from "@agentproto/secrets/identity"
import { createRendezvousServer, type RendezvousServer } from "@agentproto/rendezvous"
import { createPairingRegistry, type PairingRegistry } from "@agentproto/runtime"
import type { WebSocketConstructor } from "../channel.js"

export interface Upstream {
  /** Every request the daemon forwarded upstream. */
  requests: { method: string; path: string; headers: Record<string, string>; body: string }[]
  /** `/sse`: releases the second event (the first is sent at once). */
  releaseSse(): void
  /** Resolves once the upstream `/forever` stream was cancelled. */
  foreverCancelled: Promise<void>
}

/** The daemon's HTTP upstream, via the global `fetch` the tunnel server calls.
 *
 *   /sse        text/event-stream: event 1 now, event 2 only after releaseSse()
 *   /forever    text/event-stream that never ends (observes cancellation)
 *   /slow/<ms>  JSON after <ms>
 *   /status/<n> empty body with status n
 *   /big/<n>    a buffered text/html body of n deterministic bytes (bigBody)
 *   /text/<n>   a buffered, highly compressible text/html body of n bytes
 *   /digest     JSON {length, sha256} of the request body
 *   anything    JSON echo of method, path, headers, body
 */
export function stubUpstream(): Upstream {
  let release!: () => void
  const released = new Promise<void>(r => (release = r))
  let markCancelled!: () => void
  const foreverCancelled = new Promise<void>(r => (markCancelled = r))
  const requests: Upstream["requests"] = []
  const enc = new TextEncoder()

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = new URL(String(url))
      const path = u.pathname.replace(/^\/upstream/, "") + u.search
      const headers: Record<string, string> = {}
      new Headers(init?.headers).forEach((v, k) => (headers[k] = v))
      const raw = init?.body ? (init.body as Uint8Array) : new Uint8Array()
      if (u.pathname.endsWith("/digest")) {
        return Response.json({ length: raw.length, sha256: createHash("sha256").update(raw).digest("hex") })
      }
      const text = /\/text\/(\d+)$/.exec(u.pathname)
      if (text) return new Response(textBody(Number(text[1])), { headers: { "content-type": "text/html" } })
      const big = /\/big\/(\d+)$/.exec(u.pathname)
      if (big) return new Response(bigBody(Number(big[1])), { headers: { "content-type": "text/html" } })
      const body = new TextDecoder().decode(raw)
      requests.push({ method: init?.method ?? "GET", path, headers, body })

      if (u.pathname.endsWith("/sse")) {
        const stream = new ReadableStream<Uint8Array>({
          async start(c) {
            c.enqueue(enc.encode("event: tick\ndata: 1\n\n"))
            await released
            c.enqueue(enc.encode("event: tick\ndata: 2\n\n"))
            c.close()
          },
        })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      if (u.pathname.endsWith("/forever")) {
        let n = 0
        const stream = new ReadableStream<Uint8Array>({
          async pull(c) {
            await new Promise(r => setTimeout(r, 20))
            c.enqueue(enc.encode(`data: ${n++}\n\n`))
          },
          cancel() {
            markCancelled()
          },
        })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      const slow = /\/slow\/(\d+)$/.exec(u.pathname)
      if (slow) {
        await new Promise(r => setTimeout(r, Number(slow[1])))
        return Response.json({ slow: Number(slow[1]), path })
      }
      const status = /\/status\/(\d+)$/.exec(u.pathname)
      if (status) return new Response(null, { status: Number(status[1]), headers: { "x-status": status[1]! } })
      return new Response(JSON.stringify({ method: init?.method ?? "GET", path, headers, body }), {
        status: 200,
        headers: { "content-type": "application/json", "x-upstream": "yes" },
      })
    }),
  )
  return { requests, releaseSse: () => release(), foreverCancelled }
}

export interface Daemon {
  registry: PairingRegistry
  rendezvous: RendezvousServer
  rvUrl: string
  upstream: Upstream
  /** A fresh offer URL (daemon parked on the broker, ready for the client). */
  offer(): Promise<string>
  teardown(): Promise<void>
}

export async function startDaemon(
  opts: {
    label?: string
    /** Serve reconnects by greeting with this tunnel `error` code and closing,
     *  instead of a tunnel server (e.g. `pairing_protocol_outdated`, which a
     *  daemon sends a client it will no longer serve). The offer channel is
     *  served normally, so pairing still works. */
    reconnectGreeting?: string
    /** Confirm a pending first-contact pairing as soon as it is served, so
     *  tests that are not about the confirmation flow keep working. Set
     *  false to exercise pending -> confirm/decline directly. */
    autoConfirmPending?: boolean
    /** Delay before each outbound rendezvous dial (tests that force the
     *  client to arrive at the broker before the daemon re-parks). */
    dialDelayMs?: number
  } = {},
): Promise<Daemon> {
  const tmp = await mkdtemp(join(tmpdir(), "agentproto-pairing-"))
  const identity = await generateIdentity()
  const upstream = stubUpstream()
  const rendezvous = createRendezvousServer({ parkTimeoutMs: 5_000 })
  const { port } = await rendezvous.listen(0, "127.0.0.1")
  const rvUrl = `ws://127.0.0.1:${port}/v1`
  const daemonSockets: WebSocket[] = []

  const dial = async (url: string, signal: AbortSignal): Promise<FrameSink> => {
    if (opts.dialDelayMs) await new Promise(r => setTimeout(r, opts.dialDelayMs))
    if (signal.aborted) throw new Error("aborted")
    const ws = new WebSocket(url)
    daemonSockets.push(ws)
    return await new Promise<FrameSink>((resolve, reject) => {
      const onAbort = (): void => {
        ws.close()
        reject(new Error("aborted"))
      }
      ws.once("open", () => {
        signal.removeEventListener("abort", onAbort)
        // Adapt synchronously in the open handler, like the production dial.
        resolve(wrapWebSocket(ws as unknown as Parameters<typeof wrapWebSocket>[0]))
      })
      ws.once("error", err => reject(err))
      signal.addEventListener("abort", onAbort)
    })
  }

  const registry = createPairingRegistry({
    loadIdentity: async () => identity,
    pairingsPath: join(tmp, "pairings.json"),
    defaultRendezvousUrl: rvUrl,
    dial,
    serve: (sink, ctx) => {
      if (opts.reconnectGreeting && ctx.mode === "reconnect") {
        sink.send({ t: "error", code: opts.reconnectGreeting, message: "re-pair: run `agentproto pair offer`" })
        sink.close(opts.reconnectGreeting)
        return { close: async () => {} }
      }
      const server = createTunnelServer({
        sink,
        authorize: r => r,
        httpUpstream: "http://127.0.0.1:1/upstream",
        ...(opts.label ? { label: opts.label } : {}),
        pty: false,
      })
      if (ctx.mode === "offer" && opts.autoConfirmPending !== false) {
        void registry.confirmPending(ctx.fingerprint).catch(() => {})
      }
      return { close: () => server.close() }
    },
    handshakeTimeoutMs: 4_000,
    reconnectMinMs: 50,
    reconnectMaxMs: 200,
  })

  return {
    registry,
    rendezvous,
    rvUrl,
    upstream,
    async offer() {
      const before = rendezvous.stats.parked
      const offer = await registry.createOffer({ ttlMs: 60_000 })
      await vi.waitFor(() => {
        if (rendezvous.stats.parked <= before) throw new Error("daemon not parked yet")
      })
      return offer.url
    },
    async teardown() {
      vi.unstubAllGlobals()
      await registry.shutdown().catch(() => {})
      for (const ws of daemonSockets) ws.terminate()
      await rendezvous.close().catch(() => {})
      await rm(tmp, { recursive: true, force: true }).catch(() => {})
    },
  }
}

/** The WHATWG `WebSocket` global (the browser API; Node ≥ 22), wrapped so a
 *  test can count dials and reach the live sockets. */
export function countingWebSocket(): { WebSocket: WebSocketConstructor; sockets: globalThis.WebSocket[] } {
  const sockets: globalThis.WebSocket[] = []
  const Native = globalThis.WebSocket
  const Counting = function (url: string) {
    const ws = new Native(url)
    sockets.push(ws)
    return ws
  } as unknown as WebSocketConstructor
  return { WebSocket: Counting, sockets }
}

/** Like `countingWebSocket`, but every incoming message is delivered through
 *  one FIFO queue, `perMessageMs` apart: a slow downlink where a reply queued
 *  behind a big body arrives late. */
export function throttledWebSocket(perMessageMs: number): { WebSocket: WebSocketConstructor; sockets: globalThis.WebSocket[] } {
  const sockets: globalThis.WebSocket[] = []
  const Native = globalThis.WebSocket
  const Throttled = function (url: string) {
    const ws = new Native(url)
    let queue: Promise<void> = Promise.resolve()
    const proxy = new Proxy(ws, {
      get(target, prop) {
        if (prop === "addEventListener") {
          return (type: string, handler: (ev: Event) => void, options?: boolean | AddEventListenerOptions) => {
            if (type !== "message") return target.addEventListener(type, handler, options)
            target.addEventListener(
              "message",
              ev => {
                queue = queue.then(() => new Promise<void>(r => setTimeout(r, perMessageMs))).then(() => handler(ev))
              },
              options,
            )
          }
        }
        const v = (target as unknown as Record<string | symbol, unknown>)[prop]
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v
      },
      set(target, prop, value) {
        ;(target as unknown as Record<string | symbol, unknown>)[prop] = value
        return true
      },
    })
    sockets.push(proxy)
    return proxy
  } as unknown as WebSocketConstructor
  return { WebSocket: Throttled, sockets }
}

export async function readAll(res: Response): Promise<string> {
  return new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()))
}

/** `n` bytes of repetitive page-like text (compresses well). */
export function textBody(n: number): Uint8Array<ArrayBuffer> {
  const unit = new TextEncoder().encode("<script>const tunnel = 'gzip';</script>\n")
  const out = new Uint8Array(n)
  for (let i = 0; i < n; i++) out[i] = unit[i % unit.length]!
  return out
}

/** n deterministic, incompressible-looking bytes. */
export function bigBody(n: number, seed = 1): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(n)
  let x = seed
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    out[i] = x & 0xff
  }
  return out
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}
