/**
 * Tunnel server (daemon side).
 *
 * Sits on the local machine that actually owns the binaries (e.g. the
 * user's laptop running `agentproto serve`). Accepts spawn frames from
 * a remote host, spawns the requested child via node:child_process,
 * pipes stdio back as `stdout`/`stderr` frames, and reports lifecycle
 * via `spawned`/`exit`/`error`.
 *
 * Transport-agnostic: the caller passes a `FrameSink`. For WebSocket
 * callers, see `wrapWebSocket()` in ./ws-adapter.ts.
 *
 * Security: this process MUST refuse spawn requests by default unless
 * the caller installed an `authorize(spawn)` hook. We don't expose a
 * "trust everything" mode — every host integration is responsible for
 * deciding what the remote may exec. The hook gets the full SpawnFrame
 * and can mutate it (e.g. force `cwd` into a workspace) or reject.
 */

import { spawn, type ChildProcess } from "node:child_process"
import { hostname, platform } from "node:os"
import { gzip } from "node:zlib"
import { promisify } from "node:util"
import { decodeData } from "./node-data.js"
import {
  MAX_FRAME_PAYLOAD_BYTES,
  TUNNEL_ACCEPT_GZIP_HEADER,
  TUNNEL_ENCODING_HEADER,
  TUNNEL_VERSION,
  splitPayload,
  encodeData,
  encodeFrame,
  parseFrame,
  type ExitFrame,
  type HttpRequestFrame,
  type HttpResponseFrame,
  type SpawnFrame,
  type StderrFrame,
  type StdoutFrame,
  type TunnelFrame,
  type WsOpenFrame,
} from "./frames.js"
import type { FrameSink } from "./transport.js"

const gzipAsync = promisify(gzip)

/** Below this a response is not worth compressing for the tunnel. */
const GZIP_MIN_BYTES = 32 * 1024

/** Text-like content types that shrink well (html, js, css, json, svg, xml). */
function isCompressibleType(contentType: string): boolean {
  return /^(text\/|application\/(json|javascript|x-javascript|xml|manifest\+json)|image\/svg\+xml)/.test(
    contentType
  )
}

/**
 * Default ceiling for an upstream WS dial. An upstream that accepts the TCP
 * connection but never completes (or rejects) the WebSocket upgrade would
 * otherwise leave the `ws_open` pending forever — the host never gets an ack or
 * a reject. Bounded so a hung upstream surfaces as a 504 instead.
 */
export const DEFAULT_WS_DIAL_TIMEOUT_MS = 10_000

/**
 * Default ceiling for an `http_request` forward when the frame carries no
 * `timeoutMs`. Covers connect + buffered body (or connect + headers for a
 * stream, after which the bound is handed to `httpStreamIdleTimeoutMs`).
 */
export const DEFAULT_HTTP_FORWARD_TIMEOUT_MS = 30_000

/** One forwarded HTTP request, as reported to `onHttpLog`. */
export interface TunnelHttpLogEntry {
  method: string
  /** The path only: no query string (it can carry tokens). */
  path: string
  /** Upstream status, or the synthesized one (502/504) when it failed; 0 if none was sent. */
  status: number
  /** Response body bytes handed to the tunnel (after any tunnel gzip). */
  bytes: number
  durationMs: number
  /** The request ended before its response did: cancelled by the peer or the channel closed. */
  early: boolean
}

/**
 * Headers computed for ONE forwarded `http_request`, at the moment it is sent:
 * `url` is the full upstream URL, `body` the complete request body (a chunked
 * upload is assembled first). A `null` value removes that header from the
 * forwarded request. Fixed headers cannot carry anything bound to the request
 * (a signature over method, target and body), so this form exists for those.
 */
export type HttpInjectHeaders = (req: {
  method: string
  url: string
  body: Uint8Array | undefined
}) => Readonly<Record<string, string | null>>

/**
 * Headers the far end of a tunnel can never set on the daemon's side: a proof
 * header is computed by the daemon's own side of the hop (or not at all), so a
 * value arriving in a frame is dropped before forwarding, HTTP and WebSocket.
 */
export const TUNNEL_NEVER_FORWARDED_HEADERS: readonly string[] = ["x-agentproto-operator-credential"]

export interface TunnelServerOptions {
  sink: FrameSink
  /** Gate non-HTTP frames before any transport handler runs. */
  authorizeFrame?: (frame: TunnelFrame) => Promise<{ code: string; message: string } | undefined>
  /** Decide a complete HTTP request, including bodies assembled from chunks. */
  routeHttp?: (request: {
    method: string
    path: string
    body: Uint8Array | undefined
    signal: AbortSignal
  }) => Promise<Response | { path: string } | undefined>
  /**
   * Authorization hook. Called for each `spawn` frame BEFORE the
   * subprocess is created. Return the (possibly mutated) frame to
   * proceed; throw or return null to reject. Rejection causes an
   * `error` frame with code "spawn_unauthorized".
   *
   * No default — callers MUST decide. Pass `(req) => req` to allow
   * everything (useful for tests; never for production).
   */
  authorize: (req: SpawnFrame) => SpawnFrame | null | Promise<SpawnFrame | null>
  /**
   * Upstream HTTP base URL for `http_request` frames. The daemon
   * appends the frame's `path` and forwards. Typically the local
   * gateway address — `http://127.0.0.1:18790`. When omitted, the
   * daemon replies to any `http_request` with
   * `error: { code: "http_upstream_not_configured" }`.
   */
  httpUpstream?: string
  /**
   * Headers merged into EVERY forwarded `http_request` before it hits the
   * upstream, overriding any same-named header from the frame. Used by the E2E
   * pairing serve path to inject the daemon's own bearer token so a
   * peer-authenticated pairing passes the gateway's mutating-route token gate
   * (`checkSessionsToken` has no loopback bypass) — see DESIGN §5. Omitted for
   * the trusted `serve --connect` host, which needs no injection. The pairing
   * layer never learns or transports the user's daemon bearer beyond this hop.
   */
  httpInjectHeaders?: Readonly<Record<string, string>> | HttpInjectHeaders
  /**
   * Default ceiling for an `http_request` forward (connect + buffered body, or
   * connect + headers for a stream) when the frame carries no `timeoutMs`.
   * Defaults to DEFAULT_HTTP_FORWARD_TIMEOUT_MS. Disarmed once a streaming
   * response is detected — see `httpStreamIdleTimeoutMs` for the stream phase.
   */
  httpForwardTimeoutMs?: number
  /**
   * Idle ceiling between chunks of a STREAMING response (SSE / ndjson). A
   * stalled upstream that sends headers then hangs forever between chunks would
   * otherwise block indefinitely (the regular timeout is disarmed for streams,
   * since they're long-lived by design). Counts time since the last byte and
   * resets on every chunk, so a heartbeating stream is never cut. Omitted ⇒ no
   * idle bound (current behaviour); set it to guard against silent stalls.
   */
  httpStreamIdleTimeoutMs?: number
  /**
   * Called once per forwarded `http_request` when it ends, for an operator who
   * needs to see what crossed the tunnel (a dropped channel, a slow link).
   * Never receives the query string, headers or body. Errors it throws are
   * swallowed. Omitted ⇒ nothing is reported.
   */
  onHttpLog?: (entry: TunnelHttpLogEntry) => void
  /** User-friendly label sent in the hello frame. */
  label?: string
  /**
   * Capability identifiers advertised in the hello frame — the agent
   * adapters / tool surfaces this daemon serves (e.g. the gateway's
   * registered adapter ids). Lets a multi-daemon host enumerate and
   * route by capability without a round-trip. Omit to advertise none.
   */
  tools?: ReadonlyArray<string>
  /**
   * Set when the `sink` is an E2E-encrypted channel (a `wrapE2E` box). Purely
   * informational — surfaced to the host as `hello.capabilities.e2e` so it can
   * confirm/display that the tunnel is end-to-end encrypted. The encryption
   * itself is established by the handshake BEFORE this server is constructed
   * (see ./tunnel-e2e.ts); this flag does not turn anything on. Default false.
   */
  e2e?: boolean
  /** Advertise `hello.capabilities.e2ePadding`: this daemon's E2E wrapper
   *  supports bucket padding. Set it only on an E2E sink. Default false, so
   *  an older host is never sent padded frames. */
  e2ePadding?: boolean
  /**
   * Whether this daemon advertises PTY support. Set to true only when
   * `spawnPty` is also provided.
   */
  pty?: boolean
  /**
   * Factory for PTY-backed processes. When provided (and `pty: true`),
   * spawn frames with `pty: true` use this instead of node:child_process.
   * Injected from the CLI layer so the ACP package stays native-free.
   */
  spawnPty?: (opts: {
    command: string
    args: string[]
    cwd?: string
    env?: Record<string, string>
    cols: number
    rows: number
  }) => PtyProcess
  /**
   * Optional hook fired once per successful spawn — after authorize
   * passed and the ChildProcess has emitted its `spawn` event.
   * Lets the daemon adopt this child into a higher-level registry
   * (e.g. @agentproto/runtime's sessions registry, AIP-46) so the
   * spawn shows up in /sessions, the LocalDaemonSessionsCard, and
   * the CLI TUI alongside spawns originated locally.
   *
   * The hook is fire-and-forget — the tunnel doesn't await its
   * return. Errors from the hook are swallowed so an observer
   * registry hiccup never breaks the tunnel exchange.
   */
  onChildSpawned?: (info: {
    execId: string
    child: ChildProcess
    request: SpawnFrame
  }) => void
  /**
   * Optional hook fired when the host sends a `reconnect_soon` frame —
   * graceful drain signal during host rollover. The daemon SHOULD
   * close + reconnect immediately (skipping any backoff) so the new
   * host replica picks it up. Default: ignore (the host follows up
   * with `close(1012)` and the daemon's own reconnect supervisor
   * handles it via normal backoff, ~30 s gap).
   *
   * Implementations typically call into their connection supervisor
   * to mark the next reconnect as "no-backoff" then close the sink.
   * `reasonMs` is the host's hint for how long it will wait before
   * forcing close — daemons MAY use it to drain in-flight RPCs first.
   */
  onReconnectSoon?: (info: { reasonMs?: number }) => void
  /**
   * Factory that dials a WS connection to the local upstream. When
   * provided (and `httpUpstream` is set), the daemon advertises
   * `wsForward` capability and handles `ws_open` frames by piping the
   * upstream WS through the tunnel. Injected so `@agentproto/acp`
   * stays free of a hard `ws` dependency — the CLI provides this
   * factory using its already-pulled-in `ws` package.
   */
  dialUpstreamWs?: (params: {
    url: string
    protocols?: readonly string[]
    headers?: Readonly<Record<string, string>>
    /**
     * Aborted when the dial exceeds `wsDialTimeoutMs` (or the tunnel tears down
     * mid-dial). A cooperating implementation SHOULD abort the in-flight upgrade
     * and reject so the socket isn't left half-open; even if it doesn't, the
     * server bounds the wait independently and rejects the `ws_open`.
     */
    signal?: AbortSignal
  }) => Promise<UpstreamWebSocket>
  /**
   * Ceiling for `dialUpstreamWs` to resolve before the `ws_open` is rejected
   * with 504 `upstream_ws_timeout`. Defaults to DEFAULT_WS_DIAL_TIMEOUT_MS.
   */
  wsDialTimeoutMs?: number
  /**
   * Largest raw payload (bytes) one outgoing frame carries; bigger response
   * bodies and (negotiated) WS messages are split. Defaults to
   * `MAX_FRAME_PAYLOAD_BYTES`, sized for the rendezvous' 1 MiB message cap
   * after E2E wrapping. Also bounds an assembled chunked request body at
   * `maxRequestBodyBytes`.
   */
  maxFramePayloadBytes?: number
  /**
   * Ceiling for a chunked (`bodyChunked`) request body the daemon assembles
   * before forwarding. Default 64 MiB; over it the request is answered 413.
   */
  maxRequestBodyBytes?: number
  /**
   * Resolve a named upstream (a `ws_open` frame's `upstream` field) to an
   * HTTP base URL the daemon should dial instead of `httpUpstream`. Lets a
   * host reach an imported local service by alias (e.g. a browser capability
   * server) without ever naming a raw origin — the daemon owns the name→URL
   * mapping. Return undefined for an unknown alias (the open is rejected).
   * Omitted ⇒ every `ws_open` dials the default `httpUpstream`.
   */
  resolveWsUpstream?: (
    upstream: string
  ) => string | undefined | Promise<string | undefined>
}

/**
 * Minimal upstream WS surface — satisfied by the `ws` library's
 * client socket. Daemons supplying `dialUpstreamWs` resolve into
 * one of these as soon as the WS is OPEN. `protocol` is the
 * subprotocol negotiated by the upstream (empty string when none).
 */
export interface UpstreamWebSocket {
  readonly protocol: string
  /** Send a frame to the upstream. */
  send(data: Buffer | string, opts: { binary: boolean }): void
  /** Close the upstream connection. */
  close(code?: number, reason?: string): void
  /** Subscribe to inbound frames. */
  onMessage(handler: (data: Buffer, isBinary: boolean) => void): void
  /** Subscribe to upstream close. */
  onClose(handler: (code: number, reason: string) => void): void
  /** Subscribe to transport errors. */
  onError(handler: (err: Error) => void): void
}

/** Minimal PTY process surface — satisfied by node-pty's IPty. */
export interface PtyProcess {
  readonly pid: number
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  onData(handler: (data: string) => void): void
  onExit(handler: (event: { exitCode: number; signal?: number }) => void): void
}

export interface TunnelServer {
  /** Currently-live execId → ChildProcess. Read-only diagnostic. */
  readonly children: ReadonlyMap<string, ChildProcess>
  /** Kill all live children and close the sink. */
  close(): Promise<void>
}

/** Default ceiling for an assembled `bodyChunked` request body. */
const DEFAULT_MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024

function concatBytes(parts: readonly Uint8Array[], size?: number): Uint8Array {
  const out = new Uint8Array(size ?? parts.reduce((n, p) => n + p.length, 0))
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

/** One in-flight `http_request` forward (see `http_cancel`). */
interface HttpInflight {
  abort: AbortController
  cancelled: boolean
  /** What `onHttpLog` reports; filled as response frames go out. */
  status?: number
  bytes?: number
  /** The streamed body's reader, once a stream response is being relayed —
   *  cancelled directly too, since an upstream body need not honour the
   *  fetch signal. */
  reader?: ReadableStreamDefaultReader<Uint8Array>
}

/** Forward one request under a channel policy: the policy answers it, names
 *  the upstream path to use, or leaves it as it came. */
async function fetchRouted(
  routeHttp: NonNullable<TunnelServerOptions["routeHttp"]>,
  upstream: string,
  req: HttpRequestFrame,
  headers: Record<string, string>,
  body: Uint8Array | undefined,
  signal: AbortSignal,
): Promise<Response> {
  const route = await routeHttp({ method: req.method, path: req.path, body, signal })
  signal.throwIfAborted()
  if (route instanceof Response) return route
  const path = route?.path ?? req.path
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("..")) {
    return Response.json({ error: "invalid_path" }, { status: 400 })
  }
  const url = `${upstream.replace(/\/$/, "")}${path}`
  if (!route) return fetch(url, { method: req.method, headers, body, signal })
  return fetch(url, {
    method: req.method,
    headers: {
      accept: "application/json, text/event-stream",
      ...(body ? { "content-type": "application/json" } : {}),
      ...(headers.authorization ? { authorization: headers.authorization } : {}),
    },
    body,
    signal,
    redirect: "manual",
  })
}

export function createTunnelServer(options: TunnelServerOptions): TunnelServer {
  let opts = options
  const children = new Map<string, ChildProcess>()
  // PTY-backed processes keyed by execId (separate from pipe-based children).
  const ptyProcs = new Map<string, PtyProcess>()
  // Per-reqId map of bridged upstream WS connections. Each entry's
  // lifecycle starts at ws_open (we send open_ack on success) and ends
  // at ws_close (either direction). On tunnel teardown we close all.
  const upstreamWs = new Map<string, UpstreamWebSocket>()
  // In-flight `http_request` forwards by reqId, so an `http_cancel` (or the
  // tunnel closing) can abort the upstream call and stop a streamed body.
  const httpInflight = new Map<string, HttpInflight>()
  if (options.onHttpLog) {
    // Count what leaves for each request, without touching the call sites.
    const real = options.sink
    const decoded = (b64: string): number => Math.floor((b64.length * 3) / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0)
    opts = {
      ...options,
      sink: new Proxy(real, {
        get(target, prop) {
          if (prop === "send") {
            return (frame: TunnelFrame): void => {
              if (frame.t === "http_response" || frame.t === "http_response_head" || frame.t === "http_response_chunk") {
                const inflight = httpInflight.get(frame.reqId)
                if (inflight) {
                  if (frame.t === "http_response" || frame.t === "http_response_head") inflight.status = frame.status
                  const data = frame.t === "http_response" ? frame.body : frame.t === "http_response_chunk" ? frame.data : undefined
                  if (typeof data === "string") inflight.bytes = (inflight.bytes ?? 0) + decoded(data)
                }
              }
              target.send(frame)
            }
          }
          const value: unknown = Reflect.get(target, prop)
          return typeof value === "function" ? value.bind(target) : value
        },
      }),
    }
  }
  // Requests whose body is still arriving as `http_request_chunk` frames.
  const httpBodies = new Map<string, { frame: HttpRequestFrame; parts: Uint8Array[]; size: number }>()
  // Host→daemon WS messages still arriving as fragments (`more`), by reqId.
  const wsInbound = new Map<string, Buffer[]>()
  const maxPayload = opts.maxFramePayloadBytes ?? MAX_FRAME_PAYLOAD_BYTES
  const maxRequestBody = opts.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES
  let closed = false

  // Greet the host immediately so it can fail fast on version
  // mismatch before issuing spawns.
  opts.sink.send({
    t: "hello",
    version: TUNNEL_VERSION,
    capabilities: {
      pty: opts.pty === true,
      wsForward: opts.dialUpstreamWs !== undefined && !!opts.httpUpstream,
      httpRequestChunks: true,
      httpResponseGzip: true,
      ...(opts.dialUpstreamWs !== undefined && !!opts.httpUpstream ? { wsFragments: true } : {}),
      ...(opts.tools && opts.tools.length ? { tools: opts.tools } : {}),
      ...(opts.e2e === true ? { e2e: true } : {}),
      ...(opts.e2ePadding === true ? { e2ePadding: true } : {}),
    },
    label: opts.label,
    daemon: {
      name: "agentproto",
      version: "0.1.0-alpha",
      platform: `${platform()}/${hostname()}`,
      nodeVersion: process.version,
    },
  })

  let frameAuthorization = Promise.resolve()
  const offFrame = opts.sink.onFrame((frame) => {
    handleFrame(frame).catch((err) => {
      const message = err instanceof Error ? err.message : String(err)
      opts.sink.send({ t: "error", code: "internal", message })
    })
  })

  const offClose = opts.sink.onClose(() => {
    closed = true
    for (const [, child] of children) child.kill("SIGTERM")
    children.clear()
    for (const [, pty] of ptyProcs) pty.kill()
    ptyProcs.clear()
    for (const [, ws] of upstreamWs) {
      try {
        ws.close(1001, "tunnel_closed")
      } catch {
        /* socket may already be dead */
      }
    }
    upstreamWs.clear()
    for (const [, inflight] of httpInflight) {
      inflight.abort.abort()
      inflight.reader?.cancel().catch(() => {})
    }
    httpBodies.clear()
    wsInbound.clear()
    httpInflight.clear()
    offFrame()
    offClose()
  })

  async function handleFrame(frame: TunnelFrame): Promise<void> {
    if (opts.authorizeFrame && frame.t !== "http_request" && frame.t !== "http_request_chunk" && frame.t !== "http_cancel") {
      // Input and WebSocket fragments retain their wire order even if
      // successive policy reads complete at different speeds.
      const authorize = opts.authorizeFrame
      const decision = frameAuthorization.then(() => closed ? undefined : authorize(frame))
      frameAuthorization = decision.then(() => {}, () => {})
      const refusal = await decision
      if (closed) return
      if (refusal) {
        if (frame.t === "ws_open") opts.sink.send({ t: "ws_open_ack", reqId: frame.reqId, status: 403, error: refusal })
        else opts.sink.send({ t: "error", ...refusal, ...("execId" in frame ? { execId: frame.execId } : {}) })
        return
      }
    }
    switch (frame.t) {
      case "spawn":
        await handleSpawn(frame)
        return
      case "stdin": {
        const pty = ptyProcs.get(frame.execId)
        if (pty) {
          pty.write(Buffer.from(frame.data, "base64").toString("utf8"))
          return
        }
        const child = children.get(frame.execId)
        if (!child || !child.stdin) {
          opts.sink.send({
            t: "error",
            execId: frame.execId,
            code: "unknown_exec",
            message: `No live exec '${frame.execId}'`,
          })
          return
        }
        child.stdin.write(Buffer.from(frame.data, "base64"))
        return
      }
      case "kill": {
        const pty = ptyProcs.get(frame.execId)
        if (pty) {
          pty.kill(frame.signal ?? "SIGTERM")
          return
        }
        const child = children.get(frame.execId)
        if (!child) {
          opts.sink.send({
            t: "error",
            execId: frame.execId,
            code: "unknown_exec",
            message: `No live exec '${frame.execId}'`,
          })
          return
        }
        child.kill((frame.signal as NodeJS.Signals | undefined) ?? "SIGTERM")
        return
      }
      case "resize": {
        ptyProcs.get(frame.execId)?.resize(frame.cols, frame.rows)
        return
      }
      case "http_request":
        if (frame.bodyChunked) {
          // The body follows as http_request_chunk frames; forward at `end`.
          httpBodies.set(frame.reqId, { frame, parts: [], size: 0 })
          return
        }
        // Fire-and-forget — the handler emits its own http_response
        // frame (or error). Errors that escape handleHttpRequest
        // bubble to the outer .catch and become a generic `error`
        // frame, but the per-request error path inside the handler
        // produces an http_response with `error:` set, which is what
        // the host's forwardHttp expects.
        await handleHttpRequest(frame)
        return
      case "http_request_chunk": {
        const pending = httpBodies.get(frame.reqId)
        if (!pending) return // cancelled / unknown — drop
        if (frame.data) {
          const piece = decodeData(frame.data)
          pending.size += piece.length
          pending.parts.push(piece)
        }
        if (pending.size > maxRequestBody) {
          httpBodies.delete(frame.reqId)
          opts.sink.send({
            t: "http_response",
            reqId: frame.reqId,
            status: 413,
            error: {
              code: "request_body_too_large",
              message: `Request body exceeds ${maxRequestBody} bytes.`,
            },
          })
          return
        }
        if (!frame.end) return
        httpBodies.delete(frame.reqId)
        await handleHttpRequest(pending.frame, concatBytes(pending.parts, pending.size))
        return
      }
      case "http_cancel": {
        httpBodies.delete(frame.reqId)
        // The host gave up on this request — stop the upstream call. Nothing
        // more is sent for the reqId (the host has already dropped it).
        const inflight = httpInflight.get(frame.reqId)
        if (!inflight) return
        inflight.cancelled = true
        inflight.abort.abort()
        inflight.reader?.cancel().catch(() => {})
        return
      }
      case "ws_open":
        await handleWsOpen(frame)
        return
      case "ws_message": {
        const ws = upstreamWs.get(frame.reqId)
        if (!ws) {
          // Stale frame for a closed bridge — silently drop. Sending
          // an error frame would race with our own ws_close on the
          // teardown path.
          return
        }
        let payload = decodeData(frame.data)
        if (frame.more) {
          // A fragment: hold it until the message's last piece arrives.
          const parts = wsInbound.get(frame.reqId) ?? []
          parts.push(payload)
          wsInbound.set(frame.reqId, parts)
          return
        }
        const held = wsInbound.get(frame.reqId)
        if (held) {
          wsInbound.delete(frame.reqId)
          held.push(payload)
          payload = Buffer.concat(held)
        }
        try {
          ws.send(payload, { binary: frame.binary === true })
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          opts.sink.send({
            t: "ws_close",
            reqId: frame.reqId,
            code: 1011,
            reason: `send_failed: ${message}`,
          })
          try {
            ws.close(1011, "send_failed")
          } catch {
            /* defensive */
          }
          upstreamWs.delete(frame.reqId)
        }
        return
      }
      case "ws_close": {
        wsInbound.delete(frame.reqId)
        const ws = upstreamWs.get(frame.reqId)
        if (!ws) return
        upstreamWs.delete(frame.reqId)
        try {
          ws.close(frame.code, frame.reason)
        } catch {
          /* socket may already be dead */
        }
        return
      }
      case "ping":
        opts.sink.send({ t: "pong", nonce: frame.nonce })
        return
      case "reconnect_soon":
        // Host is shutting down this replica (e.g. k8s preStop). Fire
        // the supervisor hook so the daemon CLI can drop the WS +
        // reconnect without exponential backoff. We do NOT close the
        // sink here — that's the supervisor's call (it may want to
        // drain in-flight RPCs first using the `reasonMs` hint).
        try {
          opts.onReconnectSoon?.({
            ...(frame.reasonMs !== undefined ? { reasonMs: frame.reasonMs } : {}),
          })
        } catch {
          /* defensive — supervisor hook must never break the tunnel */
        }
        return
      case "pong":
      case "error":
        // Daemon doesn't act on these; host-side concern.
        return
      default:
        opts.sink.send({
          t: "error",
          code: "unknown_frame",
          message: `Daemon received unexpected frame type '${(frame as { t: string }).t}'`,
        })
    }
  }

  async function handleSpawn(req: SpawnFrame): Promise<void> {
    if (closed) return
    let approved: SpawnFrame | null
    try {
      approved = await opts.authorize(req)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      opts.sink.send({
        t: "error",
        execId: req.execId,
        code: "spawn_unauthorized",
        message,
      })
      return
    }
    if (!approved) {
      opts.sink.send({
        t: "error",
        execId: req.execId,
        code: "spawn_unauthorized",
        message: "Authorize hook rejected the spawn request.",
      })
      return
    }

    // PTY path — use injected spawnPty factory when pty:true is requested.
    if (approved.pty && opts.spawnPty) {
      let pty: PtyProcess
      try {
        pty = opts.spawnPty({
          command: approved.command,
          args: [...approved.args],
          cwd: approved.cwd,
          env: approved.env ? { ...approved.env } : undefined,
          cols: approved.cols ?? 80,
          rows: approved.rows ?? 24,
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        opts.sink.send({ t: "error", execId: req.execId, code: "spawn_failed", message })
        return
      }

      ptyProcs.set(req.execId, pty)
      opts.sink.send({ t: "spawned", execId: req.execId, pid: pty.pid })

      pty.onData(data => {
        opts.sink.send({ t: "stdout", execId: req.execId, data: encodeData(data) })
      })
      pty.onExit(({ exitCode, signal }) => {
        opts.sink.send({
          t: "exit",
          execId: req.execId,
          code: exitCode,
          signal: signal != null ? String(signal) : null,
        })
        ptyProcs.delete(req.execId)
      })

      if (opts.onChildSpawned) {
        try {
          // PTY processes can't be adopted as ChildProcess — pass a no-op shim
          // so the hook fires (for session visibility) without crashing.
          opts.onChildSpawned({
            execId: req.execId,
            child: { pid: pty.pid } as unknown as ChildProcess,
            request: approved,
          })
        } catch { /* fire-and-forget */ }
      }
      return
    }

    let child: ChildProcess
    try {
      child = spawn(approved.command, [...approved.args], {
        cwd: approved.cwd,
        env: { ...process.env, ...(approved.env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
        // detached:false so SIGINT/SIGTERM on the daemon kills children too.
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      opts.sink.send({
        t: "error",
        execId: req.execId,
        code: "spawn_failed",
        message,
      })
      return
    }

    children.set(req.execId, child)

    if (typeof child.pid === "number") {
      opts.sink.send({ t: "spawned", execId: req.execId, pid: child.pid })
    } else {
      // Pid is null when spawn synchronously failed. The 'error'
      // event below will fire with the real cause; we still report
      // a placeholder spawned to keep the lifecycle predictable.
      opts.sink.send({ t: "spawned", execId: req.execId, pid: -1 })
    }

    // Notify the higher-level registry (when wired) — this is what
    // makes tunnel-driven spawns visible in the daemon's
    // /sessions list alongside spawns originated locally. Errors
    // from the observer never break the tunnel.
    if (opts.onChildSpawned) {
      try {
        opts.onChildSpawned({ execId: req.execId, child, request: approved })
      } catch (err) {
        // Hook is fire-and-forget — log + continue.
        // Use console.warn directly because tunnel server has no
        // logger context.
        console.warn(
          `[tunnel-server] onChildSpawned hook threw for execId=${req.execId}: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
      }
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      const f: StdoutFrame = {
        t: "stdout",
        execId: req.execId,
        data: encodeData(chunk),
      }
      opts.sink.send(f)
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      const f: StderrFrame = {
        t: "stderr",
        execId: req.execId,
        data: encodeData(chunk),
      }
      opts.sink.send(f)
    })

    child.on("error", (err) => {
      opts.sink.send({
        t: "error",
        execId: req.execId,
        code: "child_error",
        message: err.message,
      })
    })

    child.on("exit", (code, signal) => {
      const f: ExitFrame = {
        t: "exit",
        execId: req.execId,
        code,
        signal,
      }
      opts.sink.send(f)
      children.delete(req.execId)
    })
  }

  /**
   * Open a bridged WS connection to the local upstream. Same path-
   * safety rules as `handleHttpRequest` (no absolute URLs, no `..`),
   * same hop-by-hop header stripping. The `dialUpstreamWs` factory
   * resolves to an `UpstreamWebSocket` once the upgrade is OPEN — we
   * then emit `ws_open_ack` to the host and start piping frames.
   */
  async function handleWsOpen(req: WsOpenFrame): Promise<void> {
    if (closed) return
    const reject = (
      status: number,
      code: string,
      message: string
    ): void => {
      opts.sink.send({
        t: "ws_open_ack",
        reqId: req.reqId,
        status,
        error: { code, message },
      })
    }
    if (!opts.dialUpstreamWs || !opts.httpUpstream) {
      reject(
        502,
        "ws_upstream_not_configured",
        "Daemon does not support WS forwarding — start with `--upstream ws://…` (or upgrade)."
      )
      return
    }
    if (
      !req.path.startsWith("/") ||
      req.path.startsWith("//") ||
      req.path.includes("..")
    ) {
      reject(
        400,
        "invalid_path",
        `Daemon WS forward requires a safe relative path; got '${req.path}'.`
      )
      return
    }
    const HOP_BY_HOP = new Set([
      "connection",
      "upgrade",
      "sec-websocket-version",
      "sec-websocket-key",
      "sec-websocket-extensions",
      "sec-websocket-protocol",
      "host",
      "content-length",
    ])
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      if (HOP_BY_HOP.has(k.toLowerCase()) || TUNNEL_NEVER_FORWARDED_HEADERS.includes(k.toLowerCase())) continue
      headers[k] = v
    }
    // Pick the HTTP base: a named upstream (resolved by the daemon to an
    // imported service's origin) when the frame carries one, else the
    // default gateway. The host names an alias, never a URL, so it can't
    // steer the daemon at an arbitrary origin.
    let httpBase = opts.httpUpstream
    if (req.upstream) {
      const resolved = await opts.resolveWsUpstream?.(req.upstream)
      if (!resolved) {
        reject(
          502,
          "unknown_ws_upstream",
          `No WS upstream registered for '${req.upstream}'.`
        )
        return
      }
      httpBase = resolved
    }
    // Map the http upstream base to a ws scheme. The daemon's upstream
    // is conventionally http://127.0.0.1:<port>; the same host accepts
    // WS upgrades on the same port, so ws://… works.
    const base = httpBase.replace(/^http(s?):\/\//, "ws$1://")
    const url = `${base.replace(/\/$/, "")}${req.path}`

    // Bound the dial: a hung upstream that never finishes the upgrade must not
    // strand the ws_open. Abort the dial (cooperating impls cancel the real
    // socket) AND race the timeout independently, so even an impl that ignores
    // the signal still yields a 504.
    const dialTimeoutMs = opts.wsDialTimeoutMs ?? DEFAULT_WS_DIAL_TIMEOUT_MS
    const dialAbort = new AbortController()
    let dialTimedOut = false
    let dialTimer: ReturnType<typeof setTimeout> | null = null
    const dialPromise = opts.dialUpstreamWs({
      url,
      ...(req.protocols && req.protocols.length > 0
        ? { protocols: req.protocols }
        : {}),
      headers,
      signal: dialAbort.signal,
    })
    const timeoutPromise = new Promise<never>((_resolve, rej) => {
      dialTimer = setTimeout(() => {
        dialTimedOut = true
        dialAbort.abort(new Error("ws_dial_timeout"))
        rej(new Error(`upstream WS dial timed out after ${dialTimeoutMs}ms`))
      }, dialTimeoutMs)
      if (typeof dialTimer !== "number") dialTimer.unref()
    })

    let upstream: UpstreamWebSocket
    try {
      upstream = await Promise.race([dialPromise, timeoutPromise])
    } catch (err) {
      if (dialTimer) clearTimeout(dialTimer)
      if (dialTimedOut) {
        // The timeout won the race. If the abandoned dial ever resolves, close
        // the orphaned socket so it doesn't leak.
        dialPromise.then(
          sock => {
            try {
              sock.close(1001, "dial_timeout")
            } catch {
              /* defensive */
            }
          },
          () => {},
        )
        reject(
          504,
          "upstream_ws_timeout",
          `Upstream did not complete the WS upgrade within ${dialTimeoutMs}ms.`,
        )
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      // Try to extract an HTTP status from a `ws` error like
      // `Unexpected server response: 404`.
      const m = message.match(/Unexpected server response: (\d+)/)
      const status = m ? Number.parseInt(m[1]!, 10) : 502
      reject(status, "upstream_ws_failed", message)
      return
    }
    if (dialTimer) clearTimeout(dialTimer)
    // Race: caller already abandoned us (tunnel closed mid-upgrade).
    if (closed) {
      try {
        upstream.close(1001, "tunnel_closed")
      } catch {
        /* defensive */
      }
      return
    }
    upstreamWs.set(req.reqId, upstream)
    opts.sink.send({
      t: "ws_open_ack",
      reqId: req.reqId,
      status: 101,
      ...(upstream.protocol ? { protocol: upstream.protocol } : {}),
    })

    upstream.onMessage((data, isBinary) => {
      if (!opts.sink.isOpen) return
      // Split a large message only for a host that said it reassembles;
      // older hosts get it whole (as before).
      const pieces = req.fragments === true ? splitPayload(data, maxPayload) : [data]
      pieces.forEach((piece, i) => {
        opts.sink.send({
          t: "ws_message",
          reqId: req.reqId,
          data: encodeData(piece),
          binary: isBinary,
          ...(i < pieces.length - 1 ? { more: true } : {}),
        })
      })
    })
    upstream.onClose((code, reason) => {
      if (!upstreamWs.has(req.reqId)) return
      upstreamWs.delete(req.reqId)
      if (opts.sink.isOpen) {
        opts.sink.send({
          t: "ws_close",
          reqId: req.reqId,
          code,
          ...(reason ? { reason } : {}),
        })
      }
    })
    upstream.onError(err => {
      // Errors typically precede a close; emit a stable error code in
      // the close frame so the host can distinguish from clean close.
      if (!upstreamWs.has(req.reqId)) return
      upstreamWs.delete(req.reqId)
      if (opts.sink.isOpen) {
        opts.sink.send({
          t: "ws_close",
          reqId: req.reqId,
          code: 1011,
          reason: `upstream_error: ${err.message}`,
        })
      }
      try {
        upstream.close(1011, "upstream_error")
      } catch {
        /* defensive */
      }
    })
  }

  async function handleHttpRequest(req: HttpRequestFrame, chunkedBody?: Uint8Array): Promise<void> {
    if (closed) return
    const respond = (
      partial:
        | { status: number; headers?: HttpResponseFrame["headers"]; body?: string }
        | { error: HttpResponseFrame["error"]; status: number }
    ): void => {
      opts.sink.send({
        t: "http_response",
        reqId: req.reqId,
        ...partial,
      } as HttpResponseFrame)
    }

    // Reject if no upstream is configured. Better explicit error
    // than a confusing 502 from a missing fetch target.
    if (!opts.httpUpstream) {
      respond({
        status: 502,
        error: {
          code: "http_upstream_not_configured",
          message:
            "Daemon was not started with an http upstream — cannot forward HTTP frames.",
        },
      })
      return
    }

    // Path-only is required to keep the daemon from being a generic
    // SSRF amplifier. Absolute URLs (including protocol-relative `//`)
    // and parent-traversal are rejected. Querystrings are fine.
    if (
      !req.path.startsWith("/") ||
      req.path.startsWith("//") ||
      req.path.includes("..")
    ) {
      respond({
        status: 400,
        error: {
          code: "invalid_path",
          message: `Daemon http forward requires a safe relative path; got '${req.path}'.`,
        },
      })
      return
    }

    // Strip hop-by-hop headers defensively before forwarding —
    // they're meaningful only to the previous transport hop.
    const HOP_BY_HOP = new Set([
      "connection",
      "keep-alive",
      "transfer-encoding",
      "upgrade",
      "proxy-authenticate",
      "proxy-authorization",
      "te",
      "trailer",
      "host", // upstream sets its own based on the URL
      "content-length", // fetch recomputes
      TUNNEL_ACCEPT_GZIP_HEADER, // tunnel-internal negotiation, not for the upstream
    ])
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      if (HOP_BY_HOP.has(k.toLowerCase())) continue
      headers[k] = v
    }
    // Daemon-injected headers (e.g. an internal bearer so a peer-authenticated
    // pairing passes the gateway's mutating-route token gate — DESIGN §5). These
    // win over any forwarded header of the same (case-insensitive) name.
    for (const existing of Object.keys(headers)) {
      if (TUNNEL_NEVER_FORWARDED_HEADERS.includes(existing.toLowerCase())) delete headers[existing]
    }
    const url = `${opts.httpUpstream.replace(/\/$/, "")}${req.path}`
    const bodyBytes =
      chunkedBody !== undefined ? chunkedBody : req.body === undefined ? undefined : decodeData(req.body)
    const injected =
      typeof opts.httpInjectHeaders === "function"
        ? opts.httpInjectHeaders({ method: req.method, url, body: bodyBytes })
        : opts.httpInjectHeaders
    if (injected) {
      for (const [k, v] of Object.entries(injected)) {
        const lower = k.toLowerCase()
        for (const existing of Object.keys(headers)) {
          if (existing.toLowerCase() === lower) delete headers[existing]
        }
        if (v !== null) headers[k] = v
      }
    }

    const controller = new AbortController()
    const inflight: HttpInflight = { abort: controller, cancelled: false }
    httpInflight.set(req.reqId, inflight)
    const startedAt = Date.now()
    const timeoutMs =
      req.timeoutMs ??
      opts.httpForwardTimeoutMs ??
      DEFAULT_HTTP_FORWARD_TIMEOUT_MS
    // For streaming responses (SSE / long-poll), the daemon-side
    // request must NOT abort on the regular timeout — the stream is
    // *meant* to be long-lived. We arm the timer initially, then
    // disarm it as soon as we detect a streaming response so the
    // stream can run indefinitely (the host enforces its own teardown
    // via tunnel close / explicit cancel).
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(
      () => controller.abort(),
      timeoutMs
    )
    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    }
    try {
      const upstreamRes = opts.routeHttp
        ? await fetchRouted(opts.routeHttp, opts.httpUpstream, req, headers, bodyBytes, controller.signal)
        : await fetch(url, {
        method: req.method,
        headers,
        body: bodyBytes,
        signal: controller.signal,
        // node fetch follows redirects by default — fine for MCP, the
        // upstream gateway doesn't redirect anyway.
      })
      const outHeaders: Record<string, string> = {}
      upstreamRes.headers.forEach((value, key) => {
        if (HOP_BY_HOP.has(key.toLowerCase())) return
        outHeaders[key] = value
      })

      // Streaming detection — SSE and live MJPEG responses MUST go through the
      // chunked-frame protocol so the host can pipe bytes to the
      // browser in real time. Anything else stays on the buffered
      // path for now (small JSON responses are simpler that way; we
      // can widen streaming to all responses later once it's proven).
      const contentType = (outHeaders["content-type"] ?? "").toLowerCase()
      const isStream =
        contentType.startsWith("text/event-stream") ||
        contentType.includes("application/x-ndjson") ||
        // The daemon's live browser feed (`/sessions/:id/live.mjpeg`): it only
        // ends when the stream does, so buffering it hits the forward timeout.
        contentType.startsWith("multipart/x-mixed-replace")

      if (isStream && upstreamRes.body) {
        // Disarm the request-level timeout — SSE streams are
        // long-lived by design. The host closing the tunnel (or the
        // upstream closing its end) is what terminates us now.
        clearTimer()
        opts.sink.send({
          t: "http_response_head",
          reqId: req.reqId,
          status: upstreamRes.status,
          headers: outHeaders,
        })
        const reader = upstreamRes.body.getReader()
        inflight.reader = reader
        // Inter-chunk idle bound: the request timeout is disarmed for streams,
        // so without this a stalled upstream (headers sent, then silence) hangs
        // forever. The timer resets per chunk, so a heartbeating stream is never
        // cut. `IDLE` is the sentinel for "no byte arrived within the window".
        const idleMs = opts.httpStreamIdleTimeoutMs
        const IDLE = Symbol("idle")
        type ReadResult = Awaited<ReturnType<typeof reader.read>>
        const readChunk = async (): Promise<ReadResult | typeof IDLE> => {
          if (!idleMs) return reader.read()
          let idleTimer: ReturnType<typeof setTimeout> | null = null
          const idle = new Promise<typeof IDLE>(resolve => {
            idleTimer = setTimeout(() => resolve(IDLE), idleMs)
            if (typeof idleTimer !== "number") idleTimer.unref()
          })
          try {
            return await Promise.race([reader.read(), idle])
          } finally {
            if (idleTimer) clearTimeout(idleTimer)
          }
        }
        try {
          while (true) {
            const chunk = await readChunk()
            if (inflight.cancelled) {
              await reader.cancel().catch(() => {})
              return
            }
            if (chunk === IDLE) {
              try {
                await reader.cancel()
              } catch {
                /* ignore */
              }
              opts.sink.send({
                t: "http_response_chunk",
                reqId: req.reqId,
                end: true,
                error: {
                  code: "upstream_stream_idle_timeout",
                  message: `No data from upstream for ${idleMs}ms.`,
                },
              })
              return
            }
            const { value, done } = chunk
            if (done) {
              opts.sink.send({
                t: "http_response_chunk",
                reqId: req.reqId,
                end: true,
              })
              return
            }
            if (value && value.byteLength > 0) {
              // An upstream read can be arbitrarily large; keep every frame
              // under the transport's message cap.
              for (const piece of splitPayload(value, maxPayload)) {
                opts.sink.send({
                  t: "http_response_chunk",
                  reqId: req.reqId,
                  data: encodeData(piece),
                })
              }
            }
            // Stop streaming if the tunnel sink closed under us — no
            // point feeding chunks into the void.
            if (!opts.sink.isOpen) {
              try {
                await reader.cancel()
              } catch {
                /* ignore */
              }
              return
            }
          }
        } catch (err) {
          if (inflight.cancelled) return
          const message = err instanceof Error ? err.message : String(err)
          opts.sink.send({
            t: "http_response_chunk",
            reqId: req.reqId,
            end: true,
            error: { code: "upstream_stream_failed", message },
          })
        }
        return
      }

      // Buffered path: small responses + non-SSE traffic.
      let buf: Buffer = Buffer.from(await upstreamRes.arrayBuffer())
      // `fetch` inflated the upstream body, so a large page (a 4 MB single-file
      // UI) would cross the relay at full size. Re-compress it for a client
      // that said it can inflate, when that pays off.
      const acceptsGzip = Object.entries(req.headers ?? {}).some(
        ([k, v]) => k.toLowerCase() === TUNNEL_ACCEPT_GZIP_HEADER && v === "1"
      )
      if (acceptsGzip && buf.length >= GZIP_MIN_BYTES && isCompressibleType(contentType)) {
        const packed = await gzipAsync(buf, { level: 6 })
        if (packed.length < buf.length * 0.9) {
          buf = packed
          outHeaders[TUNNEL_ENCODING_HEADER] = "gzip"
        }
      }
      if (buf.length > maxPayload) {
        // Too big for one frame: a single frame this size would exceed the
        // rendezvous' message cap once E2E-wrapped and kill the channel. Send
        // it as head + bounded chunks — both tunnel clients reassemble that
        // (buffered mode concatenates; a stream consumer reads it).
        if (inflight.cancelled) return
        opts.sink.send({
          t: "http_response_head",
          reqId: req.reqId,
          status: upstreamRes.status,
          headers: outHeaders,
        })
        const pieces = splitPayload(buf, maxPayload)
        pieces.forEach((piece, i) => {
          opts.sink.send({
            t: "http_response_chunk",
            reqId: req.reqId,
            data: encodeData(piece),
            ...(i === pieces.length - 1 ? { end: true } : {}),
          })
        })
        return
      }
      respond({
        status: upstreamRes.status,
        headers: outHeaders,
        body: buf.length > 0 ? encodeData(buf) : "",
      })
    } catch (err) {
      if (inflight.cancelled) return
      const message = err instanceof Error ? err.message : String(err)
      const aborted = err instanceof Error && err.name === "AbortError"
      respond({
        status: aborted ? 504 : 502,
        error: {
          code: aborted ? "timeout" : "upstream_fetch_failed",
          message,
        },
      })
    } finally {
      clearTimer()
      if (httpInflight.get(req.reqId) === inflight) httpInflight.delete(req.reqId)
      if (options.onHttpLog) {
        try {
          options.onHttpLog({
            method: req.method,
            path: req.path.split("?")[0] ?? req.path,
            status: inflight.status ?? 0,
            bytes: inflight.bytes ?? 0,
            durationMs: Date.now() - startedAt,
            early: inflight.cancelled || !opts.sink.isOpen,
          })
        } catch {
          /* a log hook never breaks the tunnel */
        }
      }
    }
  }

  return {
    children,
    async close() {
      if (closed) return
      closed = true
      for (const [, child] of children) child.kill("SIGTERM")
      children.clear()
      opts.sink.close("server.close")
    },
  }
}

// Re-exports for convenience — server-only callers don't need to
// reach into ./frames for these.
export { encodeFrame, parseFrame }
