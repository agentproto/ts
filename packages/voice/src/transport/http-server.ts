/**
 * HTTP transport, server half: a `WireSocket` for hosts whose proxy does not
 * relay WebSocket. Same wire protocol as wire.ts (PCM16 16 kHz up, 24 kHz
 * down, JSON control), carried by plain HTTP:
 *
 *  - downstream: one long-lived `GET`, a `text/event-stream`. Every frame is an
 *    event `id: <n>` + `data: {"k":"t"|"b","d":...}` (`b` = base64 PCM16). The
 *    final event is `event: close`. A dropped stream resumes with the standard
 *    `Last-Event-ID` header: the frames after that id are replayed, in order.
 *  - upstream: `POST` of small batches `{first, frames, ack?, fin?}`. `first`
 *    is the sequence number of the first frame of the batch; the server
 *    delivers frames strictly in sequence order, drops duplicates (a retried
 *    batch) and parks a batch that arrives early. `ack` is the last downstream
 *    id the client received (lets the server trim its replay buffer); `fin`
 *    is the client hanging up.
 *
 * Framework agnostic: the host routes the two requests to `attachDownstream`
 * and `receiveUpstream` and keeps one `HttpWireSocket` per call; it hands the
 * socket to `attachVoiceSocket` like a WebSocket. Authentication stays with
 * the host.
 */
import type { WireSocket } from "./server.js"
import { fromBase64, frameOf, isFrame, type HttpFrame } from "./http-codec.js"

/** Where the downstream is written: a Node response, a `ReadableStream` controller, ... */
export interface DownstreamSink {
  write(chunk: string): void
  end(): void
}

export interface HttpWireSocketOptions {
  /**
   * Bytes of sent frames kept for resumption (and for a client that has not
   * attached yet). When more than this is unacknowledged, the oldest are
   * dropped; a resume that needs them is refused (HTTP 410). Default 1 MiB.
   */
  replayBytes?: number
  /** Out-of-order upstream batches parked at most. Default 64. */
  maxParkedBatches?: number
  /** Send an SSE comment this often to keep proxies from closing an idle stream. Default 15000; 0 disables. */
  keepAliveMs?: number
}

export interface HttpWireSocket extends WireSocket {
  /**
   * Attach the downstream (the `GET`). Replays the frames after `lastEventId`.
   * Returns the HTTP status the host should answer with: 200 (stream open;
   * the `HTTP_STREAM_HEADERS` apply) or 410 (the frames asked for are gone).
   * A second attach replaces the first (a client reconnecting).
   */
  attachDownstream(sink: DownstreamSink, lastEventId?: string | number | null): { status: 200 | 410 }
  /** Detach without closing the call (the connection dropped; the client may resume). */
  detachDownstream(sink: DownstreamSink): void
  /** Handle the body of one upstream `POST`. Answer `status` with `body` as JSON. */
  receiveUpstream(body: unknown): { status: 200 | 400 | 409; body: { ack: number; error?: string } }
}

export const HTTP_STREAM_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache, no-transform",
  // nginx style proxies buffer a response unless told not to
  "X-Accel-Buffering": "no",
} as const

const encoder = new TextEncoder()
const sseEvent = (id: number, frame: HttpFrame) => `id: ${id}\ndata: ${JSON.stringify(frame)}\n\n`

interface Sent {
  id: number
  text: string
  bytes: number
}

export function createHttpWireSocket(opts: HttpWireSocketOptions = {}): HttpWireSocket {
  const replayBytes = opts.replayBytes ?? 1024 * 1024
  const maxParked = opts.maxParkedBatches ?? 64
  const keepAliveMs = opts.keepAliveMs ?? 15_000
  const listeners = {
    message: [] as Array<(d: Uint8Array, bin: boolean) => void>,
    close: [] as Array<() => void>,
    error: [] as Array<(e: Error) => void>,
  }
  let state = 1
  let nextId = 1
  let retained: Sent[] = []
  let retainedBytes = 0
  let sink: DownstreamSink | undefined
  let keepAlive: ReturnType<typeof setInterval> | undefined
  let closeFrameSent = false
  // upstream: frames are numbered from 0; `expected` is the next one to deliver
  let expected = 0
  const parked = new Map<number, HttpFrame[]>()

  const stopKeepAlive = () => {
    if (keepAlive) clearInterval(keepAlive)
    keepAlive = undefined
  }
  const write = (s: Sent) => {
    if (!sink) return
    try {
      sink.write(s.text)
    } catch {
      sink = undefined
    }
  }
  const retain = (s: Sent) => {
    retained.push(s)
    retainedBytes += s.bytes
    while (retainedBytes > replayBytes && retained.length > 1) retainedBytes -= retained.shift()!.bytes
  }
  const push = (frame: HttpFrame) => {
    const text = sseEvent(nextId, frame)
    const s: Sent = { id: nextId++, text, bytes: text.length }
    retain(s)
    write(s)
  }
  const fireClose = () => {
    for (const cb of listeners.close) cb()
  }
  const finishStream = () => {
    stopKeepAlive()
    const s = sink
    sink = undefined
    try {
      s?.end()
    } catch {
      /* already gone */
    }
  }
  const deliver = (frame: HttpFrame) => {
    const bin = frame.k === "b"
    const bytes = bin ? fromBase64(frame.d) : encoder.encode(frame.d)
    for (const cb of listeners.message) cb(bytes, bin)
  }

  const socket: HttpWireSocket = {
    get readyState() {
      return state
    },
    send(data) {
      if (state !== 1) return
      push(frameOf(data))
    },
    close(code, reason) {
      if (state !== 1) return
      state = 3
      if (!closeFrameSent) {
        closeFrameSent = true
        const text = `id: ${nextId}\nevent: close\ndata: ${JSON.stringify({ code: code ?? 1000, reason: reason ?? "" })}\n\n`
        retain({ id: nextId++, text, bytes: text.length })
        if (sink) {
          try {
            sink.write(text)
          } catch {
            /* already gone */
          }
        }
      }
      finishStream()
      fireClose()
    },
    on(event: string, cb: never) {
      if (event === "message") listeners.message.push(cb)
      else if (event === "error") listeners.error.push(cb)
      else listeners.close.push(cb)
    },
    attachDownstream(next, lastEventId) {
      const last = lastEventId === undefined || lastEventId === null || lastEventId === "" ? 0 : Number(lastEventId)
      if (!Number.isInteger(last) || last < 0) return { status: 410 }
      const oldest = retained[0]?.id ?? nextId
      // frames last+1 .. oldest-1 are gone
      if (last + 1 < oldest) return { status: 410 }
      // A reconnecting client replaces the stale stream.
      if (sink && sink !== next) finishStream()
      sink = next
      for (const s of retained) if (s.id > last) write(s)
      stopKeepAlive()
      if (state !== 1) {
        // The call already ended: the tail (including `close`) is delivered, then the stream ends.
        finishStream()
      } else if (keepAliveMs > 0) {
        keepAlive = setInterval(() => {
          try {
            sink?.write(": ping\n\n")
          } catch {
            sink = undefined
          }
        }, keepAliveMs)
        ;(keepAlive as { unref?: () => void }).unref?.()
      }
      return { status: 200 }
    },
    detachDownstream(s) {
      if (sink !== s) return
      sink = undefined
      stopKeepAlive()
    },
    receiveUpstream(body) {
      const b = body as { first?: unknown; frames?: unknown; ack?: unknown; fin?: unknown } | null
      const bad = (error: string) => ({ status: 400 as const, body: { ack: expected, error } })
      if (!b || typeof b !== "object") return bad("body must be an object")
      if (typeof b.ack === "number" && Number.isInteger(b.ack)) {
        let drop = 0
        for (const s of retained) {
          if (s.id > b.ack) break
          drop++
        }
        for (const s of retained.splice(0, drop)) retainedBytes -= s.bytes
      }
      const frames = b.frames === undefined ? [] : b.frames
      if (!Array.isArray(frames) || !frames.every(isFrame)) return bad("frames must be a list of {k,d}")
      const first = b.first === undefined && frames.length === 0 ? expected : b.first
      if (typeof first !== "number" || !Number.isInteger(first) || first < 0) return bad("first must be a non-negative integer")
      if (state !== 1 && frames.length > 0) return { status: 409, body: { ack: expected, error: "call ended" } }
      if (frames.length > 0 && first + frames.length > expected) {
        if (first > expected) {
          if (parked.size >= maxParked && !parked.has(first)) return bad("too many out-of-order batches")
          parked.set(first, frames)
        } else {
          // a retry or an overlap: only the unseen tail counts
          for (const f of frames.slice(expected - first)) {
            expected++
            deliver(f)
          }
        }
        // parked batches that became contiguous
        for (let again = true; again; ) {
          again = false
          for (const [start, fs] of parked) {
            if (start + fs.length <= expected) parked.delete(start)
            else if (start <= expected) {
              parked.delete(start)
              for (const f of fs.slice(expected - start)) {
                expected++
                deliver(f)
              }
              again = true
            }
          }
        }
      }
      if (b.fin === true) {
        // The client hung up: the same event a WebSocket close would be.
        if (state === 1) {
          state = 3
          finishStream()
          fireClose()
        }
      }
      return { status: 200, body: { ack: expected } }
    },
  }
  return socket
}

/** The part of a Node `ServerResponse` the sink needs. */
export interface NodeLikeResponse {
  write(chunk: string): unknown
  end(): unknown
  writeHead?(status: number, headers: Record<string, string>): unknown
  on(event: "close", cb: () => void): unknown
}

/**
 * Serve the downstream `GET` from a Node style response: writes the head,
 * attaches the sink and detaches it when the connection drops. Returns the
 * status it answered with.
 */
export function serveDownstream(
  socket: HttpWireSocket,
  res: NodeLikeResponse,
  lastEventId?: string | number | null,
): number {
  let headSent = false
  const head = (status: number, headers: Record<string, string>) => {
    if (headSent) return
    headSent = true
    res.writeHead?.(status, headers)
  }
  let ended = false
  const sink: DownstreamSink = {
    write(c) {
      if (ended) return
      head(200, { ...HTTP_STREAM_HEADERS })
      res.write(c)
    },
    end() {
      if (ended) return
      ended = true
      head(200, { ...HTTP_STREAM_HEADERS })
      res.end()
    },
  }
  const refuse = () => {
    head(410, {})
    res.end()
    return 410
  }
  if (lastEventId !== undefined && lastEventId !== null && lastEventId !== "" && !Number.isInteger(Number(lastEventId))) return refuse()
  const { status } = socket.attachDownstream(sink, lastEventId)
  if (status !== 200) return refuse()
  // Open the stream now so the client sees the head before the first frame.
  head(200, { ...HTTP_STREAM_HEADERS })
  sink.write(": open\n\n")
  res.on("close", () => socket.detachDownstream(sink))
  return 200
}
