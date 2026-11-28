/**
 * Browser half of the transport. Capture (audio in) and playback (audio out)
 * are small interfaces with Web Audio defaults in browser.ts, so the protocol
 * logic here runs and is tested without a browser.
 *
 * Playback clock: the player knows what it has queued; `interrupt` (from the
 * server, or `client.interrupt()`) flushes it at once, which is the client's
 * half of the server's `createPlaybackClock` estimate.
 */
import { LinearResampler, floatToPcm16 } from "./audio.js"
import { parseServerMessage, WIRE_INPUT_RATE, WIRE_OUTPUT_RATE, type ServerMessage } from "./wire.js"

/** The part of a browser WebSocket the client uses. */
export interface ClientSocket {
  binaryType: string
  send(data: string | ArrayBufferView | ArrayBuffer): void
  close(code?: number): void
  addEventListener(type: "open", cb: () => void): void
  addEventListener(type: "message", cb: (ev: { data: unknown }) => void): void
  addEventListener(type: "close", cb: () => void): void
  addEventListener(type: "error", cb: () => void): void
}

/** Microphone side: emits float samples at the device's own rate. */
export interface AudioCapture {
  /** Start capturing; `onSamples` gets mono float samples in [-1, 1] and their rate. */
  start(onSamples: (samples: Float32Array, sampleRate: number) => void): Promise<void>
  stop(): void
}

/** Speaker side: plays PCM at 1x and reports what is still queued. */
export interface AudioPlayer {
  enqueue(pcm16: Int16Array, sampleRate: number): void
  /** Drop everything queued (an interrupt). */
  flush(): void
  /** Audio accepted and not yet played, in ms. */
  queuedMs(): number
  close(): void
}

export interface VoiceClientOptions {
  /** A browser WebSocket, or any object shaped like one. */
  socket: ClientSocket
  capture: AudioCapture
  player: AudioPlayer
  /** Every server message, after the client has acted on it. */
  onMessage?(msg: ServerMessage): void
  /** The call is over (server `closed`, socket closed, or `end()` timed out). */
  onEnd?(): void
  /** How long `end()` waits for the server's `closed` message. Default 2000 ms. */
  endTimeoutMs?: number
}

export interface VoiceClient {
  /** Resolves once the server says `ready` and the microphone is flowing. */
  readonly ready: Promise<void>
  /** Cut the assistant off: flush local playback, tell the server. */
  interrupt(): void
  /** Hang up: ask the server to close, wait for its `closed` message. Idempotent. */
  end(): void
  /** Audio still queued for playback, in ms. */
  queuedMs(): number
}

export function createVoiceClient(opts: VoiceClientOptions): VoiceClient {
  const { socket, capture, player } = opts
  socket.binaryType = "arraybuffer"
  let ended = false
  let outputRate = WIRE_OUTPUT_RATE
  let resolveReady!: () => void
  let rejectReady!: (e: Error) => void
  const ready = new Promise<void>((res, rej) => {
    resolveReady = res
    rejectReady = rej
  })
  // An unhandled rejection must not fire when the caller never awaits `ready`.
  ready.catch(() => undefined)

  const sendJson = (o: object) => {
    try {
      socket.send(JSON.stringify(o))
    } catch {
      /* socket already gone */
    }
  }

  let endTimer: ReturnType<typeof setTimeout> | undefined
  const finish = () => {
    if (ended) return
    ended = true
    if (endTimer) clearTimeout(endTimer)
    capture.stop()
    player.close()
    rejectReady(new Error("call ended before ready"))
    opts.onEnd?.()
  }

  const startCapture = async (inputRate: number) => {
    let resampler: LinearResampler | undefined
    await capture.start((samples, sampleRate) => {
      if (ended) return
      if (!resampler || resampler.from !== sampleRate) resampler = new LinearResampler(sampleRate, inputRate)
      const out = floatToPcm16(resampler.process(samples))
      if (out.length === 0) return
      try {
        socket.send(out)
      } catch {
        /* socket already gone */
      }
    })
  }

  socket.addEventListener("message", ev => {
    if (ended) return
    const data = ev.data
    if (typeof data === "string") {
      const msg = parseServerMessage(data)
      if (!msg) return
      if (msg.type === "ready") {
        outputRate = msg.outputRate || WIRE_OUTPUT_RATE
        startCapture(msg.inputRate || WIRE_INPUT_RATE).then(resolveReady, e => {
          rejectReady(e instanceof Error ? e : new Error(String(e)))
          sendJson({ type: "end" })
          finish()
        })
      } else if (msg.type === "interrupt") player.flush()
      opts.onMessage?.(msg)
      if (msg.type === "closed") {
        finish()
        try {
          socket.close(1000)
        } catch {
          /* already closed */
        }
      }
      return
    }
    if (data instanceof ArrayBuffer) {
      const even = data.byteLength - (data.byteLength % 2)
      if (even > 0) player.enqueue(new Int16Array(data.slice(0, even)), outputRate)
    }
  })
  socket.addEventListener("close", finish)
  socket.addEventListener("error", finish)

  return {
    ready,
    interrupt() {
      if (ended) return
      player.flush()
      sendJson({ type: "interrupt" })
    },
    end() {
      if (ended || endTimer) return
      sendJson({ type: "end" })
      // Wait for the server's `closed` (it carries the call report); give up after a bound.
      endTimer = setTimeout(() => {
        finish()
        try {
          socket.close(1000)
        } catch {
          /* already closed */
        }
      }, opts.endTimeoutMs ?? 2000)
    },
    queuedMs: () => player.queuedMs(),
  }
}
