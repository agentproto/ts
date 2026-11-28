/**
 * Server half of the browser transport: bridges one WebSocket to one voice
 * session. The host opens the session (usually `startCascade`) with the
 * `emit` and `playback` this module hands it; the module owns the wire
 * format (see wire.ts) and keeps the playback clock honest.
 *
 * It is socket-library agnostic: any object shaped like `WireSocket`
 * (the `ws` package's WebSocket fits) works. Authentication, brain, and
 * billing stay with the host.
 */
import type { AudioFrame, VoiceEmit, VoiceSession } from "../types.js"
import { createPlaybackClock, type PlaybackClock } from "../playback-clock.js"
import { pcm16Ms } from "./audio.js"
import { parseClientControl, WIRE_INPUT_RATE, WIRE_OUTPUT_RATE, type ServerMessage } from "./wire.js"

export interface WireSocket {
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
  /** `ws` convention: 1 = OPEN. Omit when the socket has no such state. */
  readonly readyState?: number
  on(event: "message", cb: (data: Uint8Array, isBinary: boolean) => void): void
  on(event: "close", cb: () => void): void
  /** A socket error (reset, TLS failure). Handled here so it cannot crash the host. */
  on(event: "error", cb: (err: Error) => void): void
}

export interface VoiceSocketContext {
  /** Hand this to the session: it writes the wire format. */
  emit: VoiceEmit
  /** Hand this to `startCascade({ playback })`: it tracks what the client has yet to play. */
  playback: PlaybackClock
}

export interface AttachVoiceSocketOptions {
  /** Open the session. A throw sends an `error` message and closes the socket. */
  open(ctx: VoiceSocketContext): Promise<VoiceSession>
  /** Rate of the microphone frames the client sends. Default 16 kHz. */
  inputRate?: number
  /**
   * Rate of the audio the session emits, sent to the client in `ready`. It must
   * equal the TTS sample rate: frames carry no rate on the wire, and a frame
   * emitted at another rate sends an `error` message (once) instead of
   * playing at the wrong speed silently. Default 24 kHz.
   */
  outputRate?: number
  /** Extra fields for the `ready` message (a session id, for instance). */
  ready?: Record<string, unknown>
  /** Called once when the call ends, for any reason; its result rides on `closed`. */
  report?(): unknown | Promise<unknown>
  /** Clock for the playback estimate (tests). */
  now?: () => number
}

export interface AttachedVoiceSocket {
  /** End the call: close the session, send `closed`, close the socket. Idempotent. */
  end(): Promise<void>
}

const OPEN = 1

export function attachVoiceSocket(ws: WireSocket, opts: AttachVoiceSocketOptions): AttachedVoiceSocket {
  const inputRate = opts.inputRate ?? WIRE_INPUT_RATE
  const outputRate = opts.outputRate ?? WIRE_OUTPUT_RATE
  const playback = createPlaybackClock(opts.now)
  let session: VoiceSession | undefined
  let ending: Promise<void> | undefined
  let rateWarned = false
  let seq = 0
  let carry: Uint8Array | undefined

  const live = () => ws.readyState === undefined || ws.readyState === OPEN
  const sendJson = (m: ServerMessage) => {
    if (!live()) return
    try {
      ws.send(JSON.stringify(m))
    } catch {
      /* socket already gone */
    }
  }

  const emit: VoiceEmit = {
    audio(frame) {
      if (!live()) return
      const bytes = new Uint8Array(frame.pcm16)
      if (bytes.byteLength === 0) return
      if (frame.sampleRate && frame.sampleRate !== outputRate) {
        if (!rateWarned) {
          rateWarned = true
          sendJson({ type: "error", message: `audio at ${frame.sampleRate} Hz, transport announced ${outputRate} Hz` })
        }
        return
      }
      playback.sent(pcm16Ms(bytes.byteLength, outputRate))
      try {
        ws.send(bytes)
      } catch {
        /* socket already gone */
      }
    },
    userTranscript: (text, final) => sendJson({ type: "user", text, final }),
    assistantTranscript: (text, final) => sendJson({ type: "assistant", text, final }),
    toolCallStart: () => undefined,
    toolCallEnd: () => undefined,
    interrupt() {
      playback.reset()
      sendJson({ type: "interrupt" })
    },
    responseComplete: () => sendJson({ type: "complete" }),
    error: err => sendJson({ type: "error", message: err.message }),
  }

  const finishCall = async (): Promise<void> => {
    try {
      await session?.close()
    } catch {
      /* closing is best effort */
    }
    let report: unknown
    try {
      report = await opts.report?.()
    } catch {
      /* a failing report must not keep the call open */
    }
    sendJson(report === undefined ? { type: "closed" } : { type: "closed", report })
    if (live()) ws.close(1000, "done")
  }
  // One in-flight promise: a second caller waits for the same close and report.
  const end = (): Promise<void> => (ending ??= finishCall())

  const pushPcm = (data: Uint8Array) => {
    if (!session) return
    let bytes = data
    if (carry) {
      const merged = new Uint8Array(carry.byteLength + data.byteLength)
      merged.set(carry, 0)
      merged.set(data, carry.byteLength)
      bytes = merged
      carry = undefined
    }
    if (bytes.byteLength % 2 === 1) {
      carry = bytes.slice(bytes.byteLength - 1)
      bytes = bytes.subarray(0, bytes.byteLength - 1)
    }
    if (bytes.byteLength === 0) return
    const copy = bytes.slice().buffer as ArrayBuffer
    const frame: AudioFrame = { pcm16: copy, sampleRate: inputRate, sequenceNumber: seq++ }
    void Promise.resolve(session.pushAudio(frame)).catch(err => emit.error(err instanceof Error ? err : new Error(String(err))))
  }

  ws.on("message", (data, isBinary) => {
    if (ending || !session) return
    if (isBinary) return pushPcm(data)
    const ctl = parseClientControl(new TextDecoder().decode(data))
    if (!ctl) return
    if (ctl.type === "interrupt") {
      playback.reset()
      void session.interrupt().catch(() => undefined)
    } else void end()
  })
  ws.on("close", () => {
    void end()
  })
  ws.on("error", () => {
    void end()
  })

  opts
    .open({ emit, playback })
    .then(s => {
      if (ending) return void s.close().catch(() => undefined)
      session = s
      sendJson({ ...opts.ready, type: "ready", inputRate, outputRate })
    })
    .catch(err => {
      sendJson({ type: "error", message: err instanceof Error ? err.message : "voice engine unavailable" })
      void end()
    })

  return { end }
}
