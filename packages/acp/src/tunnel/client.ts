/**
 * Tunnel client (host side).
 *
 * Sits on the orchestrator (e.g. Acme API). Speaks to a remote daemon
 * over a `FrameSink`. Exposes `spawn(command, args, opts)` that returns
 * an object shaped like Node's `ChildProcess` — same `.stdin` /
 * `.stdout` / `.stderr` / `.on('exit')` / `.kill()` surface. This lets
 * the existing ACP protocol arm drive remote subprocesses with zero
 * code changes; the arm thinks it's talking to a local child.
 *
 * The duck is intentionally minimal — only the methods the ACP arm
 * actually calls. If you need the full ChildProcess interface, wrap
 * this with a node:stream.Readable shim.
 */

import { EventEmitter } from "node:events"
import { Readable, Writable } from "node:stream"
import { randomUUID } from "node:crypto"
import { decodeData } from "./node-data.js"
import {
  MAX_FRAME_PAYLOAD_BYTES,
  TUNNEL_VERSION,
  encodeData,
  splitPayload,
  type ExitFrame,
  type HelloFrame,
  type HttpRequestFrame,
  type HttpResponseFrame,
  type SpawnFrame,
  type SpawnedFrame,
  type StderrFrame,
  type StdoutFrame,
  type TunnelFrame,
  type WsOpenFrame,
} from "./frames.js"
import type { FrameSink } from "./transport.js"

/** Resolved response from `forwardHttp`. Mirrors `HttpResponseFrame`
 *  but with the body decoded back to a Buffer for the caller. */
export interface TunnelHttpResponse {
  status: number
  headers: Readonly<Record<string, string>>
  body: Buffer
  /** Set when the daemon failed to complete the upstream call. */
  error?: Readonly<{
    code: string
    message: string
  }>
}

/** Resolved response from `forwardHttpStream`. Body is a Web
 *  `ReadableStream<Uint8Array>` — consume it to receive chunks as
 *  they arrive from the daemon's upstream (SSE, long-poll, NDJSON).
 *  The stream closes when the daemon's upstream closes OR an upstream
 *  error occurs (surfaced as a stream error on the reader). */
export interface TunnelHttpStreamResponse {
  status: number
  headers: Readonly<Record<string, string>>
  body: ReadableStream<Uint8Array>
}

export interface TunnelHttpRequest {
  method: string
  path: string
  headers?: Readonly<Record<string, string>>
  body?: Buffer | Uint8Array | string
  /** Per-request timeout in ms. Default 30_000. */
  timeoutMs?: number
}

export interface TunnelWebSocketOpenRequest {
  /** Path + querystring on the daemon-local upstream. Daemon prepends
   *  its `ws://<upstream>` base; absolute URLs are rejected. */
  path: string
  /** Optional registered upstream to dial instead of the daemon's default
   *  gateway — a NAME the daemon resolves to a base URL (e.g. an imported
   *  service alias). The host never names a raw origin. */
  upstream?: string
  /** Headers forwarded to the upstream upgrade. Hop-by-hop / Sec-* are
   *  stripped by the daemon. Cookies are NOT forwarded unless the
   *  daemon was started with `--upstream-cookies`. */
  headers?: Readonly<Record<string, string>>
  /** Subprotocols requested. Echoed in `protocol` on success. */
  protocols?: readonly string[]
  /** How long to wait for the upstream upgrade before erroring. The
   *  message stream itself has no timeout (WS lives as long as either
   *  end keeps it open). Default 30_000. */
  openTimeoutMs?: number
}

/**
 * Bridged WS connection. Mirrors the surface of a browser WebSocket
 * minus URL/protocol bookkeeping — the host already chose those when
 * calling `forwardWebSocket`. Messages are typed as text (UTF-8 string)
 * or binary (Uint8Array); the bridge preserves the upstream's framing.
 */
export interface TunnelWebSocket {
  /** True until `close` runs in either direction. */
  readonly readyState: "open" | "closing" | "closed"
  /** Selected subprotocol from the upstream's upgrade response, if any. */
  readonly protocol: string | null
  /** Send a frame to the daemon's upstream. No-op when not open. */
  send(data: string | Uint8Array): void
  /** Initiate a clean close. Idempotent. */
  close(code?: number, reason?: string): void
  /** Subscribe to inbound frames. Returns an unsubscribe fn. */
  onMessage(
    listener: (data: Buffer, isBinary: boolean) => void
  ): () => void
  /** Subscribe to close. Fires exactly once (after either side closes
   *  OR the tunnel itself drops). Returns an unsubscribe fn. */
  onClose(listener: (code: number, reason: string) => void): () => void
  /** Subscribe to transport-level errors. Closes follow shortly. */
  onError(listener: (err: Error) => void): () => void
}

export interface TunnelClientOptions {
  sink: FrameSink
  /**
   * Reject the `spawn` call if the daemon hasn't sent its `hello`
   * within this window. Defaults to 10s — generous for high-latency
   * tunnels but fast enough that misconfigured daemons fail loudly.
   */
  helloTimeoutMs?: number
}

export interface TunnelSpawnOptions {
  cwd?: string
  env?: Readonly<Record<string, string>>
  /** Allocate a PTY on the daemon. Requires `hello.capabilities.pty`. */
  pty?: boolean
  /** Initial PTY column width (ignored when `pty` is false). Default 80. */
  cols?: number
  /** Initial PTY row height (ignored when `pty` is false). Default 24. */
  rows?: number
}

/**
 * Minimal ChildProcess-shaped duck. Covers the surface our ACP arm
 * calls; expand only when a real consumer needs more.
 */
export interface TunnelChildProcess {
  readonly execId: string
  readonly pid: number | null
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  /** "exit" → (code, signal). "error" → (Error). */
  on(event: "exit", listener: (code: number | null, signal: string | null) => void): this
  on(event: "error", listener: (err: Error) => void): this
  kill(signal?: NodeJS.Signals | number): boolean
  /** Send a terminal resize to the daemon. No-op if the exec isn't PTY-backed. */
  resize(cols: number, rows: number): void
}

export interface TunnelClient {
  /**
   * Resolves once the daemon has sent its `hello` frame, OR rejects
   * with a tunnel-level error. Subsequent calls return the cached
   * promise.
   */
  ready(): Promise<HelloFrame>
  spawn(
    command: string,
    args: readonly string[],
    opts?: TunnelSpawnOptions
  ): Promise<TunnelChildProcess>
  /**
   * Forward an HTTP request through the tunnel to the daemon's
   * configured upstream (typically `http://127.0.0.1:<port>`). The
   * daemon completes the upstream call and replies with the response,
   * which this promise resolves to. Rejects on tunnel-transport
   * failure; the daemon-reported HTTP status (incl. 5xx) is returned
   * in the resolved value.
   *
   * Streaming responses (text/event-stream, NDJSON, multipart/x-mixed-replace) are buffered into
   * the returned Buffer. For real streaming, use `forwardHttpStream`.
   */
  forwardHttp(req: TunnelHttpRequest): Promise<TunnelHttpResponse>
  /**
   * Stream an HTTP response through the tunnel. The promise resolves
   * as soon as the response head (status + headers) arrives — the
   * body chunks then flow through `body` (a ReadableStream) until the
   * daemon's upstream closes. Required for SSE / NDJSON / long-poll
   * upstreams where buffering until the end would defeat the point.
   * For one-shot HTTP, prefer `forwardHttp`.
   */
  forwardHttpStream(req: TunnelHttpRequest): Promise<TunnelHttpStreamResponse>
  /**
   * Open a bridged WebSocket through the tunnel. The promise resolves
   * once the daemon has completed the upstream upgrade; from that
   * point messages flow via the returned `TunnelWebSocket`.
   *
   * Rejects on:
   *   - missing `hello.capabilities.wsForward` — older daemon, no bridge
   *   - upstream upgrade failure (4xx/5xx) — `cause` carries the status
   *   - timeout waiting for `ws_open_ack`
   */
  forwardWebSocket(req: TunnelWebSocketOpenRequest): Promise<TunnelWebSocket>
  close(): Promise<void>
}

export function createTunnelClient(opts: TunnelClientOptions): TunnelClient {
  const helloTimeoutMs = opts.helloTimeoutMs ?? 10_000
  let hello: HelloFrame | null = null
  let helloPromise: Promise<HelloFrame> | null = null
  let rejectHello: ((err: Error) => void) | null = null
  /** Latched so an error or close that lands between the handshake and the
   *  caller's first ready() is not lost to the race. */
  let preHelloError: Error | null = null
  let closedBeforeHello = false

  // Per-execId routing tables. We dispatch incoming frames to the
  // right child duck by execId; spawn awaits its own `spawned` /
  // `error` reply via these one-shot resolvers.
  const childByExec = new Map<string, TunnelChildDuck>()
  const spawnPending = new Map<
    string,
    { resolve: (frame: SpawnedFrame) => void; reject: (err: Error) => void }
  >()

  // Inflight HTTP forwards keyed by reqId. Each entry's mode depends
  // on which API the caller used:
  //   - "buffered": forwardHttp(). Resolves once the full body has
  //     arrived (either as a single `http_response` frame, OR as
  //     `http_response_head` + chunks that get concatenated here).
  //   - "stream": forwardHttpStream(). Resolves on `http_response_head`
  //     with a ReadableStream that's fed by subsequent chunk frames.
  //     For backward-compat with daemons that emit a single
  //     `http_response`, we synthesize a one-chunk stream + end.
  // Either mode handles either server response shape — the daemon's
  // streaming decision is purely server-side (Content-Type based), and
  // the client adapts.
  type HttpPending =
    | {
        mode: "buffered"
        resolve: (resp: TunnelHttpResponse) => void
        reject: (err: Error) => void
        timer: ReturnType<typeof setTimeout>
        // Set when daemon starts a chunked response.
        streamHead: {
          status: number
          headers: Record<string, string>
        } | null
        streamChunks: Buffer[]
      }
    | {
        mode: "stream"
        resolveHead: (resp: TunnelHttpStreamResponse) => void
        reject: (err: Error) => void
        timer: ReturnType<typeof setTimeout>
        // Set once the head arrives — drains pendingChunks into it.
        controller: ReadableStreamDefaultController<Uint8Array> | null
        pendingChunks: Buffer[]
        headEmitted: boolean
        // Goes true after `end: true` so a late close-of-tunnel doesn't
        // try to error a closed controller.
        ended: boolean
      }
  const httpPending = new Map<string, HttpPending>()

  // Per-reqId routing for bridged WS connections. Lifecycle:
  //   1. forwardWebSocket() inserts a `wsOpenPending` entry + sends ws_open
  //   2. Daemon emits ws_open_ack → we resolve the open promise into a
  //      TunnelWebSocketDuck, move it to `wsByReq`, drop the pending entry
  //   3. Bidirectional ws_message frames route to the duck
  //   4. ws_close in either direction tears the duck down + drops from the map
  //   5. Tunnel close errors all open WSes with code 1006
  type WsPending = {
    resolve: (ws: TunnelWebSocket) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
  }
  const wsOpenPending = new Map<string, WsPending>()
  const wsByReq = new Map<string, TunnelWebSocketDuck>()
  // Daemon→host WS messages still arriving as fragments (`more`), by reqId.
  const wsFragments = new Map<string, Buffer[]>()

  /** Send an `http_request`. A body above MAX_FRAME_PAYLOAD_BYTES goes out as
   *  `http_request_chunk` frames when the daemon accepts them — one frame that
   *  size would exceed a rendezvous' message cap once E2E-wrapped. Older
   *  daemons get it inline, as before. */
  function sendHttpRequest(
    base: Omit<HttpRequestFrame, "body" | "bodyChunked">,
    body: Buffer | undefined,
  ): void {
    if (
      body !== undefined &&
      body.length > MAX_FRAME_PAYLOAD_BYTES &&
      hello?.capabilities.httpRequestChunks === true
    ) {
      opts.sink.send({ ...base, bodyChunked: true })
      const pieces = splitPayload(body)
      pieces.forEach((piece, i) => {
        opts.sink.send({
          t: "http_request_chunk",
          reqId: base.reqId,
          data: encodeData(piece),
          ...(i === pieces.length - 1 ? { end: true } : {}),
        })
      })
      return
    }
    opts.sink.send({ ...base, ...(body !== undefined ? { body: encodeData(body) } : {}) })
  }

  const offFrame = opts.sink.onFrame((frame) => routeIncoming(frame))
  const offClose = opts.sink.onClose((reason) => {
    if (!hello) {
      closedBeforeHello = true
      rejectHello?.(new Error(`Tunnel closed before hello${reason ? `: ${reason}` : ""}.`))
    }
    for (const [, duck] of childByExec) duck.__handleSinkClosed()
    childByExec.clear()
    for (const [, p] of spawnPending) {
      p.reject(new Error("Tunnel closed before spawn completed."))
    }
    spawnPending.clear()
    for (const [, p] of httpPending) {
      clearTimeout(p.timer)
      if (p.mode === "buffered") {
        p.reject(new Error("Tunnel closed before HTTP response arrived."))
      } else {
        // For an active stream, error the controller so the consumer's
        // reader.read() rejects instead of hanging forever. If the head
        // hasn't been emitted yet, reject the head promise too.
        if (!p.headEmitted) {
          p.reject(new Error("Tunnel closed before HTTP response head arrived."))
        } else if (p.controller && !p.ended) {
          try {
            p.controller.error(new Error("Tunnel closed mid-stream."))
          } catch {
            /* already closed */
          }
        }
      }
    }
    httpPending.clear()
    for (const [, p] of wsOpenPending) {
      clearTimeout(p.timer)
      p.reject(new Error("Tunnel closed before WS upgrade completed."))
    }
    wsOpenPending.clear()
    for (const [, duck] of wsByReq) {
      duck.__handleSinkClosed()
    }
    wsByReq.clear()
    offFrame()
    offClose()
  })

  function routeIncoming(frame: TunnelFrame): void {
    switch (frame.t) {
      case "hello":
        if (frame.version !== TUNNEL_VERSION) {
          // Mismatch — surface via the ready() rejection. We don't
          // tear down the sink because the caller may want to
          // negotiate a fallback.
          throw new Error(
            `Tunnel daemon speaks ${frame.version}; this client speaks ${TUNNEL_VERSION}.`
          )
        }
        hello = frame
        return
      case "spawned": {
        const pending = spawnPending.get(frame.execId)
        if (pending) {
          spawnPending.delete(frame.execId)
          pending.resolve(frame)
        }
        return
      }
      case "stdout": {
        const duck = childByExec.get(frame.execId)
        duck?.__pushStdout(decodeData((frame as StdoutFrame).data))
        return
      }
      case "stderr": {
        const duck = childByExec.get(frame.execId)
        duck?.__pushStderr(decodeData((frame as StderrFrame).data))
        return
      }
      case "exit": {
        const duck = childByExec.get(frame.execId)
        duck?.__handleExit(frame as ExitFrame)
        childByExec.delete(frame.execId)
        return
      }
      case "error": {
        if (frame.execId) {
          const pending = spawnPending.get(frame.execId)
          if (pending) {
            spawnPending.delete(frame.execId)
            pending.reject(new Error(`${frame.code}: ${frame.message}`))
            return
          }
          const duck = childByExec.get(frame.execId)
          duck?.__pushError(new Error(`${frame.code}: ${frame.message}`))
          return
        }
        // Tunnel-level error. Before the hello it is the reason the channel
        // will not become usable (e.g. a revoked pairing's `pairing_revoked`),
        // so latch it and reject a pending ready() instead of letting it sit
        // out the hello timeout. After the hello, callers observe it.
        if (!hello) {
          preHelloError = new Error(`${frame.code}: ${frame.message}`)
          rejectHello?.(preHelloError)
        }
        return
      }
      case "http_response": {
        // Buffered response from the daemon — single-frame body.
        const pending = httpPending.get(frame.reqId)
        if (!pending) return
        httpPending.delete(frame.reqId)
        clearTimeout(pending.timer)
        const body = frame.body ? decodeData(frame.body) : Buffer.alloc(0)
        if (pending.mode === "buffered") {
          pending.resolve({
            status: frame.status,
            headers: frame.headers ?? {},
            body,
            ...(frame.error ? { error: frame.error } : {}),
          })
        } else {
          // Caller asked for a stream but the daemon decided to send
          // a single buffered response. Synthesize a one-chunk stream
          // so the same consumer code path works.
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              if (body.length > 0) controller.enqueue(new Uint8Array(body))
              controller.close()
            },
          })
          pending.resolveHead({
            status: frame.status,
            headers: frame.headers ?? {},
            body: stream,
          })
        }
        return
      }
      case "http_response_head": {
        const pending = httpPending.get(frame.reqId)
        if (!pending) return
        const headers = frame.headers ?? {}
        if (pending.mode === "stream") {
          // Wire a ReadableStream whose controller drains any chunks
          // we've buffered while waiting for the head frame (rare —
          // chunks shouldn't precede the head — but harmless).
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              pending.controller = controller
              for (const chunk of pending.pendingChunks) {
                if (chunk.length > 0) controller.enqueue(new Uint8Array(chunk))
              }
              pending.pendingChunks = []
            },
            cancel: () => {
              // Consumer abandoned the stream — clean up the pending
              // entry. We don't send a cancel frame to the daemon
              // (the protocol doesn't define one), so the daemon will
              // keep streaming until its upstream closes; we simply
              // drop frames we still receive.
              if (httpPending.get(frame.reqId) === pending) {
                clearTimeout(pending.timer)
                httpPending.delete(frame.reqId)
              }
            },
          })
          pending.headEmitted = true
          // Stream is long-lived — disarm the buffered-mode timeout
          // (it was a safety net for a stuck buffered response).
          clearTimeout(pending.timer)
          pending.resolveHead({
            status: frame.status,
            headers,
            body: stream,
          })
        } else {
          // Buffered caller, streaming server — start accumulating
          // chunks; we'll resolve once `end: true` arrives.
          pending.streamHead = { status: frame.status, headers }
        }
        return
      }
      case "http_response_chunk": {
        const pending = httpPending.get(frame.reqId)
        if (!pending) return
        const data = frame.data ? decodeData(frame.data) : Buffer.alloc(0)
        if (pending.mode === "stream") {
          if (frame.error) {
            // Upstream error mid-stream — surface it on the reader.
            try {
              pending.controller?.error(
                new Error(`${frame.error.code}: ${frame.error.message}`)
              )
            } catch {
              /* already closed */
            }
            pending.ended = true
            clearTimeout(pending.timer)
            httpPending.delete(frame.reqId)
            return
          }
          if (pending.controller) {
            if (data.length > 0) {
              try {
                pending.controller.enqueue(new Uint8Array(data))
              } catch {
                /* reader detached — drop */
              }
            }
            if (frame.end) {
              try {
                pending.controller.close()
              } catch {
                /* already closed */
              }
              pending.ended = true
              clearTimeout(pending.timer)
              httpPending.delete(frame.reqId)
            }
          } else {
            // Head hasn't been processed yet — buffer until it is.
            if (data.length > 0) pending.pendingChunks.push(data)
            if (frame.end) {
              // Race: chunk-end before head. Defer closing until head
              // creates the controller.
              pending.ended = true
            }
          }
        } else {
          // Buffered mode — accumulate chunks; resolve on end.
          if (data.length > 0) pending.streamChunks.push(data)
          if (frame.error) {
            clearTimeout(pending.timer)
            httpPending.delete(frame.reqId)
            const concatenated = Buffer.concat(pending.streamChunks)
            pending.resolve({
              status: pending.streamHead?.status ?? 502,
              headers: pending.streamHead?.headers ?? {},
              body: concatenated,
              error: frame.error,
            })
            return
          }
          if (frame.end) {
            clearTimeout(pending.timer)
            httpPending.delete(frame.reqId)
            const concatenated = Buffer.concat(pending.streamChunks)
            pending.resolve({
              status: pending.streamHead?.status ?? 200,
              headers: pending.streamHead?.headers ?? {},
              body: concatenated,
            })
          }
        }
        return
      }
      case "ws_open_ack": {
        const pending = wsOpenPending.get(frame.reqId)
        if (!pending) return
        wsOpenPending.delete(frame.reqId)
        clearTimeout(pending.timer)
        if (frame.error || frame.status !== 101) {
          const code = frame.error?.code ?? `http_${frame.status}`
          const msg =
            frame.error?.message ??
            `Upstream WS upgrade returned ${frame.status}`
          pending.reject(new Error(`${code}: ${msg}`))
          return
        }
        const duck = new TunnelWebSocketDuck(
          frame.reqId,
          frame.protocol ?? null,
          opts.sink,
          () => {
            wsByReq.delete(frame.reqId)
            wsFragments.delete(frame.reqId)
          },
          hello?.capabilities.wsFragments === true
        )
        wsByReq.set(frame.reqId, duck)
        pending.resolve(duck)
        return
      }
      case "ws_message": {
        const duck = wsByReq.get(frame.reqId)
        if (!duck) return // stale frame after close — drop
        const piece = decodeData(frame.data)
        if (frame.more) {
          const parts = wsFragments.get(frame.reqId) ?? []
          parts.push(piece)
          wsFragments.set(frame.reqId, parts)
          return
        }
        const held = wsFragments.get(frame.reqId)
        wsFragments.delete(frame.reqId)
        duck.__handleMessage(held ? Buffer.concat([...held, piece]) : piece, frame.binary === true)
        return
      }
      case "ws_close": {
        // Resolve a pending open if the daemon closes before acking
        // (e.g. upstream refused mid-upgrade and emitted close).
        const pending = wsOpenPending.get(frame.reqId)
        if (pending) {
          wsOpenPending.delete(frame.reqId)
          clearTimeout(pending.timer)
          pending.reject(
            new Error(
              `WS closed before upgrade (code ${frame.code}${frame.reason ? `: ${frame.reason}` : ""})`
            )
          )
          return
        }
        const duck = wsByReq.get(frame.reqId)
        if (duck) {
          wsByReq.delete(frame.reqId)
          duck.__handleClose(frame.code, frame.reason ?? "")
        }
        return
      }
      case "ping":
        opts.sink.send({ t: "pong", nonce: frame.nonce })
        return
      case "pong":
      case "spawn":
      case "stdin":
      case "kill":
      case "resize":
      case "http_request":
      case "ws_open":
        // Not expected on the host side; ignore.
        return
    }
  }

  return {
    ready() {
      if (hello) return Promise.resolve(hello)
      if (preHelloError) return Promise.reject(preHelloError)
      if (closedBeforeHello || !opts.sink.isOpen) {
        return Promise.reject(new Error("Tunnel closed before hello."))
      }
      if (helloPromise) return helloPromise
      helloPromise = new Promise<HelloFrame>((resolve, reject) => {
        let settled = false
        let off = (): void => {}
        let offClose = (): void => {}
        const fail = (err: Error): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          off()
          offClose()
          rejectHello = null
          reject(err)
        }
        const timer = setTimeout(() => {
          fail(new Error(`Tunnel daemon did not send hello within ${helloTimeoutMs}ms.`))
        }, helloTimeoutMs)
        rejectHello = fail
        offClose = opts.sink.onClose((reason) => {
          fail(new Error(`Tunnel closed before hello${reason ? `: ${reason}` : ""}.`))
        })
        // Rebind sink listener so we resolve on the next hello, and fail fast
        // when the transport closes first instead of waiting out the timeout.
        off = opts.sink.onFrame((frame) => {
          if (frame.t !== "hello") return
          if (frame.version !== TUNNEL_VERSION) {
            fail(
              new Error(
                `Tunnel daemon speaks ${frame.version}; client speaks ${TUNNEL_VERSION}.`
              )
            )
            return
          }
          if (settled) return
          settled = true
          clearTimeout(timer)
          off()
          offClose()
          rejectHello = null
          hello = frame
          resolve(frame)
        })
      })
      return helloPromise
    },

    async spawn(command, args, spawnOpts) {
      if (!hello) await this.ready()
      if (spawnOpts?.pty && hello?.capabilities.pty !== true) {
        throw new Error(
          `Tunnel daemon '${hello?.label ?? "(unnamed)"}' does not advertise PTY support.`
        )
      }
      const execId = randomUUID()
      const req: SpawnFrame = {
        t: "spawn",
        execId,
        command,
        args,
        cwd: spawnOpts?.cwd,
        env: spawnOpts?.env,
        pty: spawnOpts?.pty,
        ...(spawnOpts?.pty ? { cols: spawnOpts.cols ?? 80, rows: spawnOpts.rows ?? 24 } : {}),
      }
      const spawnedFrame = await new Promise<SpawnedFrame>(
        (resolve, reject) => {
          spawnPending.set(execId, { resolve, reject })
          opts.sink.send(req)
        }
      )
      const duck = new TunnelChildDuck(execId, spawnedFrame.pid, opts.sink)
      childByExec.set(execId, duck)
      return duck
    },

    async forwardHttp(req: TunnelHttpRequest): Promise<TunnelHttpResponse> {
      if (!hello) await this.ready()
      const reqId = randomUUID()
      const timeoutMs = req.timeoutMs ?? 30_000
      const body = req.body === undefined ? undefined : Buffer.from(req.body)
      const frame: Omit<HttpRequestFrame, "body" | "bodyChunked"> = {
        t: "http_request",
        reqId,
        method: req.method,
        path: req.path,
        ...(req.headers ? { headers: req.headers } : {}),
        timeoutMs,
      }
      return new Promise<TunnelHttpResponse>((resolve, reject) => {
        // Belt-and-suspenders timeout: in addition to the daemon-side
        // enforcement, we time out client-side at timeoutMs + 5s so a
        // misbehaving daemon can't stall this promise forever.
        const timer = setTimeout(() => {
          httpPending.delete(reqId)
          reject(
            new Error(
              `Tunnel forwardHttp(${req.method} ${req.path}) timed out after ${timeoutMs + 5_000}ms.`
            )
          )
        }, timeoutMs + 5_000)
        httpPending.set(reqId, {
          mode: "buffered",
          resolve,
          reject,
          timer,
          streamHead: null,
          streamChunks: [],
        })
        sendHttpRequest(frame, body)
      })
    },

    async forwardHttpStream(
      req: TunnelHttpRequest
    ): Promise<TunnelHttpStreamResponse> {
      if (!hello) await this.ready()
      const reqId = randomUUID()
      // Streaming requests don't enforce a body-completion timeout —
      // SSE / long-poll streams are *meant* to stay open. We do gate
      // the HEAD on a generous-but-finite window so a daemon that
      // silently drops the request still surfaces an error rather
      // than hanging forever; once head arrives, the timer is cleared.
      const headTimeoutMs = req.timeoutMs ?? 30_000
      const body = req.body === undefined ? undefined : Buffer.from(req.body)
      // Daemon-side request timeout: pass a very large number so the
      // daemon doesn't kill its own fetch before the stream completes.
      // Daemon detects SSE content-type and disarms its timer anyway,
      // but for non-SSE callers using forwardHttpStream this keeps
      // things safe.
      const frame: Omit<HttpRequestFrame, "body" | "bodyChunked"> = {
        t: "http_request",
        reqId,
        method: req.method,
        path: req.path,
        ...(req.headers ? { headers: req.headers } : {}),
        timeoutMs: 24 * 60 * 60 * 1000, // 24h — effectively "forever"
      }
      return new Promise<TunnelHttpStreamResponse>((resolveHead, reject) => {
        const timer = setTimeout(() => {
          if (httpPending.has(reqId)) {
            httpPending.delete(reqId)
            reject(
              new Error(
                `Tunnel forwardHttpStream(${req.method} ${req.path}) head did not arrive within ${headTimeoutMs}ms.`
              )
            )
          }
        }, headTimeoutMs)
        httpPending.set(reqId, {
          mode: "stream",
          resolveHead,
          reject,
          timer,
          controller: null,
          pendingChunks: [],
          headEmitted: false,
          ended: false,
        })
        sendHttpRequest(frame, body)
      })
    },

    async forwardWebSocket(
      req: TunnelWebSocketOpenRequest
    ): Promise<TunnelWebSocket> {
      const h = await this.ready()
      if (h.capabilities.wsForward !== true) {
        throw new Error(
          `Tunnel daemon '${h.label ?? "(unnamed)"}' does not advertise wsForward capability. Update the daemon to forward browser WS upgrades.`
        )
      }
      const reqId = randomUUID()
      const timeoutMs = req.openTimeoutMs ?? 30_000
      const frame: WsOpenFrame = {
        t: "ws_open",
        reqId,
        path: req.path,
        ...(req.upstream ? { upstream: req.upstream } : {}),
        ...(req.headers ? { headers: req.headers } : {}),
        ...(req.protocols && req.protocols.length > 0
          ? { protocols: req.protocols }
          : {}),
        // We reassemble `more` fragments, so the daemon may split big messages.
        fragments: true,
      }
      return new Promise<TunnelWebSocket>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!wsOpenPending.has(reqId)) return
          wsOpenPending.delete(reqId)
          reject(
            new Error(
              `Tunnel forwardWebSocket(${req.path}) did not receive ws_open_ack within ${timeoutMs}ms.`
            )
          )
        }, timeoutMs)
        wsOpenPending.set(reqId, { resolve, reject, timer })
        opts.sink.send(frame)
      })
    },

    async close() {
      opts.sink.close("client.close")
    },
  }
}

/**
 * Internal ChildProcess duck. Public methods mirror the subset of
 * Node's ChildProcess that our ACP arm calls; double-underscored
 * methods are control hooks for the client.
 */
class TunnelChildDuck extends EventEmitter implements TunnelChildProcess {
  readonly execId: string
  pid: number | null
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  private readonly sink: FrameSink
  private exited = false

  constructor(execId: string, pid: number, sink: FrameSink) {
    super()
    this.execId = execId
    this.pid = pid > 0 ? pid : null
    this.sink = sink

    // stdout / stderr are passive Readables — consumers attach
    // listeners and we push() data as it arrives.
    this.stdout = new Readable({ read() {} })
    this.stderr = new Readable({ read() {} })

    // stdin is a Writable that converts each chunk to a `stdin` frame.
    this.stdin = new Writable({
      write(chunk: Buffer | string, _enc, cb) {
        sink.send({
          t: "stdin",
          execId,
          data: encodeData(chunk),
        })
        cb()
      },
      // Sending an empty stdin frame on `final` mirrors the local
      // semantics of closing a child's stdin (signal EOF). Daemons
      // ignore empty payloads, so this is safe even if the child
      // doesn't care about EOF.
      final(cb) {
        sink.send({ t: "stdin", execId, data: "" })
        cb()
      },
    })
  }

  __pushStdout(buf: Buffer): void {
    this.stdout.push(buf)
  }

  __pushStderr(buf: Buffer): void {
    this.stderr.push(buf)
  }

  __pushError(err: Error): void {
    this.emit("error", err)
  }

  __handleExit(frame: ExitFrame): void {
    if (this.exited) return
    this.exited = true
    this.stdout.push(null)
    this.stderr.push(null)
    this.emit("exit", frame.code, frame.signal)
  }

  __handleSinkClosed(): void {
    if (this.exited) return
    this.exited = true
    this.stdout.push(null)
    this.stderr.push(null)
    this.emit(
      "exit",
      null,
      "SIGHUP" // surrogate signal — the tunnel went away
    )
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    if (this.exited) return false
    this.sink.send({
      t: "kill",
      execId: this.execId,
      signal: typeof signal === "string" ? signal : `SIG${signal}`,
    })
    return true
  }

  resize(cols: number, rows: number): void {
    if (this.exited) return
    this.sink.send({ t: "resize", execId: this.execId, cols, rows })
  }
}

/**
 * Internal duck for a bridged WS. Mirrors the `TunnelWebSocket`
 * interface; double-underscored methods are control hooks called by
 * the client's frame router.
 *
 * Listener semantics:
 *   - `onMessage` fires for every `ws_message` frame routed here
 *   - `onClose` fires exactly once, either when the daemon emits
 *     `ws_close`, when the caller calls `.close()`, or when the
 *     underlying tunnel disappears (with code 1006 in that case)
 *   - `onError` fires for transport-level errors; close follows
 */
class TunnelWebSocketDuck implements TunnelWebSocket {
  readonly protocol: string | null
  private _readyState: "open" | "closing" | "closed" = "open"
  private readonly reqId: string
  private readonly sink: FrameSink
  private readonly onCleanup: () => void
  /** The daemon reassembles `more` fragments (hello `wsFragments`). */
  private readonly fragment: boolean
  private readonly messageListeners = new Set<
    (data: Buffer, isBinary: boolean) => void
  >()
  private readonly closeListeners = new Set<
    (code: number, reason: string) => void
  >()
  private readonly errorListeners = new Set<(err: Error) => void>()

  constructor(
    reqId: string,
    protocol: string | null,
    sink: FrameSink,
    onCleanup: () => void,
    fragment = false
  ) {
    this.reqId = reqId
    this.protocol = protocol
    this.sink = sink
    this.onCleanup = onCleanup
    this.fragment = fragment
  }

  get readyState(): "open" | "closing" | "closed" {
    return this._readyState
  }

  send(data: string | Uint8Array): void {
    if (this._readyState !== "open") return
    const bytes =
      typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data)
    // Split a large message only for a daemon that reassembles; older
    // daemons get it whole (as before).
    const pieces = this.fragment ? splitPayload(bytes) : [bytes]
    pieces.forEach((piece, i) => {
      this.sink.send({
        t: "ws_message",
        reqId: this.reqId,
        data: encodeData(piece),
        binary: typeof data !== "string",
        ...(i < pieces.length - 1 ? { more: true } : {}),
      })
    })
  }

  close(code: number = 1000, reason?: string): void {
    if (this._readyState === "closed") return
    if (this._readyState === "open") {
      this._readyState = "closing"
      this.sink.send({
        t: "ws_close",
        reqId: this.reqId,
        code,
        ...(reason ? { reason } : {}),
      })
    }
    // Fire local close immediately so the caller's onClose handler
    // runs without waiting for the daemon's echo. The daemon's later
    // ws_close (if any) is dropped because routeIncoming has already
    // removed us from wsByReq via __handleClose.
    this.__handleClose(code, reason ?? "")
  }

  onMessage(
    listener: (data: Buffer, isBinary: boolean) => void
  ): () => void {
    this.messageListeners.add(listener)
    return () => this.messageListeners.delete(listener)
  }

  onClose(listener: (code: number, reason: string) => void): () => void {
    this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }

  onError(listener: (err: Error) => void): () => void {
    this.errorListeners.add(listener)
    return () => this.errorListeners.delete(listener)
  }

  __handleMessage(data: Buffer, isBinary: boolean): void {
    if (this._readyState !== "open") return
    for (const l of this.messageListeners) {
      try {
        l(data, isBinary)
      } catch {
        /* listener threw — don't let it tear down siblings */
      }
    }
  }

  __handleClose(code: number, reason: string): void {
    if (this._readyState === "closed") return
    this._readyState = "closed"
    this.onCleanup()
    for (const l of this.closeListeners) {
      try {
        l(code, reason)
      } catch {
        /* swallow */
      }
    }
    this.messageListeners.clear()
    this.closeListeners.clear()
    this.errorListeners.clear()
  }

  __handleSinkClosed(): void {
    if (this._readyState === "closed") return
    for (const l of this.errorListeners) {
      try {
        l(new Error("Tunnel closed mid-WS."))
      } catch {
        /* swallow */
      }
    }
    this.__handleClose(1006, "tunnel_closed")
  }
}
