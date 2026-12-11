/**
 * WebSocket transport, next to the request / response one in `transport.ts`.
 *
 * Same rule as there: a driver never holds a credential. The transport owns the
 * token and adds it to the handshake; a caller can pass neither a credential
 * header nor an absolute URL, so the token can only go to the configured base.
 *
 * A session is a long-lived two-way channel. When a `BailGate` is given, a
 * session holds the exclusive bail from open to close: it is released on any
 * disconnection (client, remote, error) and when the session sees no traffic
 * for the gate's idle timeout, in which case the transport closes the socket.
 *
 * No dependency: the socket implementation is injectable, and the default is
 * the platform's global `WebSocket`.
 */
import { BailGate, type Bail } from "./exclusive"
import { ModelHostError } from "./errors"
import { assertNoCredentials } from "./transport"

/** The small slice of the WHATWG WebSocket this transport needs. */
export interface WebSocketLike {
  readonly readyState: number
  binaryType?: string
  send(data: string | ArrayBufferLike | ArrayBufferView): void
  close(code?: number, reason?: string): void
  addEventListener(type: "open" | "message" | "close" | "error", listener: (ev: any) => void): void
}

export type WebSocketFactory = (url: string, init: { headers: Record<string, string> }) => WebSocketLike

const OPEN = 1

/**
 * Relies on the runtime's `WebSocket` constructor honouring a `{ headers }` second argument
 * (Node's global does). A browser constructor would treat it as subprotocols and drop the
 * token: pass `webSocketImpl` there.
 */
export const defaultWebSocketFactory: WebSocketFactory = (url, init) => {
  const Impl = (globalThis as { WebSocket?: new (u: string, o?: unknown) => WebSocketLike }).WebSocket
  if (!Impl) throw new ModelHostError("invalid_request", { message: "no WebSocket implementation available; pass webSocketImpl" })
  return new Impl(url, { headers: init.headers })
}

export type SessionEnd = "client" | "remote" | "error" | "idle"

export type WebSocketMessage = string | Uint8Array

export interface WebSocketSession {
  /** The bail this session holds, when the transport is exclusive. */
  readonly bail?: Bail
  send(data: string | Uint8Array): void
  /** Messages in arrival order; the iteration ends when the session ends. */
  messages(): AsyncIterable<WebSocketMessage>
  /** Closes the session (idempotent) and releases the bail. */
  close(): void
  /** Resolves, once, with why the session ended. */
  readonly closed: Promise<SessionEnd>
}

export interface WebSocketTransportOptions {
  /** `ws://`, `wss://`, `http://` or `https://` base (http maps to ws). */
  baseUrl: string
  /** Sent as `Authorization: Bearer` in the handshake. Never part of the URL. */
  token?: string
  webSocketImpl?: WebSocketFactory
  /**
   * When set, sessions are exclusive: one at a time, freed on disconnection and on idleness.
   * Keep the gate's idle timeout well above `connectTimeoutMs`: a bail whose handshake outlasts
   * it is free for another caller before the session opens.
   */
  bail?: BailGate
  /** Give up the handshake after this long. Default 15 000 ms. */
  connectTimeoutMs?: number
  /** Allow a clear-text `ws://` base on a non-loopback host (an already-protected network). Default false. */
  allowInsecure?: boolean
  /** Clock and timers, injectable for tests. */
  nowMs?: () => number
}

export interface WebSocketOpenRequest {
  /** Path relative to the base. Absolute URLs are refused. */
  path: string
  query?: Readonly<Record<string, string>>
  /** Who asks; recorded on the bail. */
  holder: string
  /** Non-credential headers only. */
  headers?: Readonly<Record<string, string>>
}

export interface WebSocketTransport {
  open(req: WebSocketOpenRequest): Promise<WebSocketSession>
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"])

function toWsBase(raw: string, allowInsecure: boolean): string {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    throw new ModelHostError("invalid_request", { message: "WebSocket base URL is not a valid URL" })
  }
  const scheme = u.protocol === "https:" ? "wss:" : u.protocol === "http:" ? "ws:" : u.protocol
  if (scheme !== "ws:" && scheme !== "wss:") throw new ModelHostError("invalid_request", { message: `unsupported scheme ${u.protocol}` })
  if (scheme === "ws:" && !allowInsecure && !LOOPBACK.has(u.hostname)) {
    throw new ModelHostError("invalid_request", { message: "clear-text ws:// is refused outside loopback (use wss://, or allowInsecure)" })
  }
  u.protocol = scheme
  return u.toString().replace(/\/+$/, "")
}

export function createWebSocketTransport(opts: WebSocketTransportOptions): WebSocketTransport {
  const base = toWsBase(opts.baseUrl, opts.allowInsecure === true)
  const factory = opts.webSocketImpl ?? defaultWebSocketFactory
  const now = opts.nowMs ?? (() => Date.now())
  const connectTimeoutMs = opts.connectTimeoutMs ?? 15_000
  if (!(connectTimeoutMs > 0)) throw new RangeError("connectTimeoutMs must be > 0")
  const gate = opts.bail

  return {
    async open(req) {
      assertNoCredentials({ method: "GET", path: req.path, headers: req.headers })
      if (/^[a-z][a-z0-9+.-]*:/i.test(req.path) || req.path.startsWith("//")) {
        throw new ModelHostError("invalid_request", { message: "WebSocket path must be relative to the configured base" })
      }
      const qs = req.query && Object.keys(req.query).length ? `?${new URLSearchParams(req.query).toString()}` : ""
      const url = `${base}${req.path.startsWith("/") ? "" : "/"}${req.path}${qs}`

      let bail: Bail | undefined
      if (gate) {
        const got = gate.acquire(req.holder, now())
        if (!got.ok) {
          throw new ModelHostError("capacity_unavailable", {
            retryAfterSeconds: got.retryAfterSeconds,
            detail: "exclusive_bail_held",
            message: "this target takes one client at a time and another holds it",
          })
        }
        bail = got.bail
      }
      const free = () => {
        if (gate && bail) gate.release(bail.id)
      }

      const headers: Record<string, string> = { ...(req.headers ?? {}) }
      if (opts.token) headers.authorization = `Bearer ${opts.token}`

      let ws: WebSocketLike
      try {
        ws = factory(url, { headers })
        ws.binaryType = "arraybuffer"
        await waitOpen(ws, connectTimeoutMs)
      } catch (e) {
        free()
        throw e instanceof ModelHostError ? e : new ModelHostError("network_error", { cause: e, message: "WebSocket connection failed" })
      }
      // The idle clock runs from the open session, not from the acquire: a slow handshake must not eat it.
      if (gate && bail) gate.touch(bail.id, now())
      return makeSession(ws, bail, gate, now)
    },
  }
}

function waitOpen(ws: WebSocketLike, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === OPEN) return resolve()
    // Listeners cannot be removed from the minimal socket type: a flag makes them inert once settled.
    let settled = false
    const timer = setTimeout(() => {
      settled = true
      try {
        ws.close()
      } catch {
        /* already gone */
      }
      reject(new ModelHostError("network_error", { message: `WebSocket handshake timed out after ${timeoutMs} ms` }))
    }, timeoutMs)
    ws.addEventListener("open", () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    })
    ws.addEventListener("error", () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new ModelHostError("network_error", { message: "WebSocket handshake failed" }))
    })
    ws.addEventListener("close", () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new ModelHostError("network_error", { message: "WebSocket closed during the handshake" }))
    })
  })
}

function makeSession(ws: WebSocketLike, bail: Bail | undefined, gate: BailGate | undefined, now: () => number): WebSocketSession {
  const queue: WebSocketMessage[] = []
  const waiters: Array<(r: IteratorResult<WebSocketMessage>) => void> = []
  let ended = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let resolveClosed!: (r: SessionEnd) => void
  const closed = new Promise<SessionEnd>(r => (resolveClosed = r))

  const end = (why: SessionEnd, closeSocket: boolean) => {
    if (ended) return
    ended = true
    if (timer) clearTimeout(timer)
    if (gate && bail) gate.release(bail.id)
    if (closeSocket) {
      try {
        ws.close(why === "idle" ? 4000 : 1000, why)
      } catch {
        /* already gone */
      }
    }
    for (const w of waiters.splice(0)) w({ value: undefined, done: true })
    resolveClosed(why)
  }

  const armIdle = () => {
    if (!gate || !bail) return
    if (timer) clearTimeout(timer)
    const left = gate.idleRemainingMs(now())
    if (left === undefined) return end("idle", true)
    timer = setTimeout(() => {
      // Activity may have moved the deadline since this timer was armed.
      const remaining = gate.idleRemainingMs(now())
      if (remaining === undefined || remaining <= 0) end("idle", true)
      else armIdle()
    }, Math.max(1, left))
  }
  const activity = () => {
    if (ended || !gate || !bail) return
    if (!gate.touch(bail.id, now())) return end("idle", true)
    armIdle()
  }
  armIdle()

  ws.addEventListener("message", (ev: { data: unknown }) => {
    if (ended) return
    activity()
    if (ended) return
    const d = ev.data
    const msg: WebSocketMessage | undefined =
      typeof d === "string" ? d : d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : undefined
    if (msg === undefined) return
    const w = waiters.shift()
    if (w) w({ value: msg, done: false })
    else queue.push(msg)
  })
  ws.addEventListener("close", () => end("remote", false))
  ws.addEventListener("error", () => end("error", true))

  return {
    bail,
    closed,
    send(data) {
      if (ended) throw new ModelHostError("network_error", { message: "WebSocket session is closed" })
      activity()
      if (ended) throw new ModelHostError("network_error", { message: "WebSocket session is closed" })
      ws.send(data)
    },
    close() {
      end("client", true)
    },
    messages() {
      return {
        [Symbol.asyncIterator]: () => ({
          next: (): Promise<IteratorResult<WebSocketMessage>> => {
            const m = queue.shift()
            if (m !== undefined) return Promise.resolve({ value: m, done: false })
            if (ended) return Promise.resolve({ value: undefined, done: true })
            return new Promise(res => waiters.push(res))
          },
          return: () => {
            end("client", true)
            return Promise.resolve({ value: undefined, done: true })
          },
        }),
      }
    },
  }
}
