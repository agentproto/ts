/**
 * HTTP transport, client half: a `ClientSocket` that talks the protocol of
 * http-server.ts with `fetch` only (no WebSocket). Hand it to
 * `createVoiceClient({ socket })` in place of a browser WebSocket.
 *
 *  - `open` fires when the downstream `GET` answers 200;
 *  - `send` queues a frame; frames leave in small `POST` batches (every
 *    `flushMs`, or sooner past `maxBatchBytes`), one in flight at a time, each
 *    retried with the same sequence number on a network failure, so the server
 *    sees every frame once and in order;
 *  - a dropped downstream reconnects with `Last-Event-ID`; the server replays
 *    what was missed. When it cannot (410) or retries run out, `error` then
 *    `close` fire;
 *  - `close()` flushes what is queued, tells the server (`fin`), then fires `close`.
 */
import { fromBase64, frameOf, isFrame, type HttpFrame } from "./http-codec.js"
import type { ClientSocket } from "./client.js"

export interface HttpClientSocketOptions {
  /** The call's endpoint: `GET` is the downstream, `POST` the upstream. */
  url: string
  /** Default: global `fetch`. */
  fetch?: typeof fetch
  /** Extra headers on every request (an authorization token, for instance). */
  headers?: Record<string, string>
  /** Wait this long to batch frames before a `POST`. Default 50 ms. */
  flushMs?: number
  /** Flush at once past this many frames bytes (base64 size). Default 16 KiB. */
  maxBatchBytes?: number
  /** Retries of a failed `POST`, and reconnects of a dropped downstream. Default 3. */
  maxRetries?: number
  /** Base of the retry backoff. Default 200 ms (doubles each time). */
  retryDelayMs?: number
  /** Acknowledge the downstream to the server after this many frames when nothing else is posted. Default 50. */
  ackEvery?: number
}

type Listener = (ev: { data: unknown }) => void

export function createHttpClientSocket(opts: HttpClientSocketOptions): ClientSocket {
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a))
  const flushMs = opts.flushMs ?? 50
  const maxBatchBytes = opts.maxBatchBytes ?? 16 * 1024
  const maxRetries = opts.maxRetries ?? 3
  const retryDelayMs = opts.retryDelayMs ?? 200
  const ackEvery = opts.ackEvery ?? 50
  const listeners: Record<string, Listener[]> = {}
  const fire = (type: string, data?: unknown) => {
    for (const cb of [...(listeners[type] ?? [])]) {
      try {
        cb({ data })
      } catch {
        /* a listener must not break the transport */
      }
    }
  }
  const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

  let finished = false
  let opened = false
  let closing = false
  let aborter = new AbortController()
  let lastDown = 0
  let ackedDown = 0
  // upstream
  let nextSeq = 0
  let queue: HttpFrame[] = []
  let queueBytes = 0
  let queueFirst = 0
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let posting: Promise<void> = Promise.resolve()

  const sock: ClientSocket = {
    binaryType: "blob",
    send(data) {
      if (finished || closing) return
      const f = frameOf(data)
      if (queue.length === 0) queueFirst = nextSeq
      queue.push(f)
      nextSeq++
      queueBytes += f.d.length
      if (queueBytes >= maxBatchBytes) schedule(0)
      else schedule(flushMs)
    },
    close() {
      if (finished || closing) return
      closing = true
      if (flushTimer) clearTimeout(flushTimer)
      flushTimer = undefined
      // Flush the tail, then hang up.
      posting = posting
        .then(() => postBatch(true))
        .catch(() => undefined)
        .then(() => end())
    },
    addEventListener(type: string, cb: Listener | (() => void)) {
      ;(listeners[type] ??= []).push(cb as Listener)
    },
  }

  const headers = (extra?: Record<string, string>) => ({ ...opts.headers, ...extra })

  function end() {
    if (finished) return
    finished = true
    if (flushTimer) clearTimeout(flushTimer)
    aborter.abort()
    fire("close")
  }
  function fail(err: Error) {
    if (finished) return
    fire("error")
    end()
  }

  function schedule(ms: number) {
    if (flushTimer && ms > 0) return
    if (flushTimer) clearTimeout(flushTimer)
    flushTimer = setTimeout(() => {
      flushTimer = undefined
      posting = posting.then(() => postBatch(false)).catch(() => undefined)
    }, ms)
  }

  /** POST what is queued (and the ack / fin). Retries the same body so the sequence numbers hold. */
  async function postBatch(fin: boolean): Promise<void> {
    if (finished && !fin) return
    while (!opened && !finished) await sleep(10)
    if (finished) return
    const frames = queue
    const first = queueFirst
    queue = []
    queueBytes = 0
    const body = JSON.stringify({
      first: frames.length ? first : nextSeq,
      frames,
      ...(lastDown > ackedDown ? { ack: lastDown } : {}),
      ...(fin ? { fin: true } : {}),
    })
    const sentAck = lastDown
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await doFetch(opts.url, { method: "POST", headers: headers({ "Content-Type": "application/json" }), body })
        if (res.ok) {
          ackedDown = Math.max(ackedDown, sentAck)
          return
        }
        // 4xx: the server refuses this body; retrying cannot help
        if (res.status >= 400 && res.status < 500) throw new Error(`upstream refused: HTTP ${res.status}`)
        throw new Error(`upstream HTTP ${res.status}`)
      } catch (err) {
        const refused = err instanceof Error && err.message.startsWith("upstream refused")
        if (finished) return
        if (refused || attempt >= maxRetries) {
          if (!fin) fail(err instanceof Error ? err : new Error(String(err)))
          return
        }
        await sleep(retryDelayMs * 2 ** attempt)
      }
    }
  }

  function onEvent(raw: string) {
    let id: number | undefined
    let event = "message"
    const data: string[] = []
    for (const line of raw.split("\n")) {
      if (line.startsWith(":")) continue
      const i = line.indexOf(":")
      const name = i < 0 ? line : line.slice(0, i)
      const value = i < 0 ? "" : line.slice(line[i + 1] === " " ? i + 2 : i + 1)
      if (name === "id") id = Number(value)
      else if (name === "event") event = value
      else if (name === "data") data.push(value)
    }
    if (data.length === 0 && event === "message") return
    if (id !== undefined && Number.isInteger(id)) {
      // a replay may repeat what arrived before the drop
      if (id <= lastDown) return
      lastDown = id
    }
    if (event === "close") {
      end()
      return
    }
    let frame: unknown
    try {
      frame = JSON.parse(data.join("\n"))
    } catch {
      return
    }
    if (!isFrame(frame)) return
    if (frame.k === "t") fire("message", frame.d)
    else {
      const bytes = fromBase64(frame.d)
      fire("message", bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
    }
    if (lastDown - ackedDown >= ackEvery && !flushTimer) {
      posting = posting.then(() => postBatch(false)).catch(() => undefined)
    }
  }

  async function downstream() {
    let failures = 0
    while (!finished) {
      try {
        const res = await doFetch(opts.url, {
          method: "GET",
          headers: headers({ Accept: "text/event-stream", ...(lastDown > 0 ? { "Last-Event-ID": String(lastDown) } : {}) }),
          signal: aborter.signal,
        })
        if (res.status === 410) throw Object.assign(new Error("downstream cannot resume (410)"), { fatal: true })
        if (!res.ok || !res.body) throw new Error(`downstream HTTP ${res.status}`)
        failures = 0
        if (!opened) {
          opened = true
          fire("open")
        }
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buf = ""
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n")
          let at: number
          while ((at = buf.indexOf("\n\n")) >= 0) {
            const raw = buf.slice(0, at)
            buf = buf.slice(at + 2)
            onEvent(raw)
            if (finished) return
          }
        }
        if (finished) return
        // The server ended the stream without `close`: resume.
        throw new Error("downstream dropped")
      } catch (err) {
        if (finished) return
        if ((err as { fatal?: boolean }).fatal || ++failures > maxRetries) {
          fail(err instanceof Error ? err : new Error(String(err)))
          return
        }
        await sleep(retryDelayMs * 2 ** (failures - 1))
      }
    }
  }

  void downstream()
  return sock
}

