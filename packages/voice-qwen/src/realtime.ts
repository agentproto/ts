/**
 * Qwen Realtime (`qwen-audio-3.1-realtime-flash`, Alibaba Cloud Model Studio
 * / DashScope) as a `RealtimeProvider`: one WebSocket per session, server-side
 * turn detection, native turn end and barge-in with server-side cancellation.
 *
 * Wire protocol, as published in the official Alibaba Cloud Model Studio
 * docs (checked 2026-12-02):
 *   - https://www.alibabacloud.com/help/en/model-studio/audio-realtime-websocket-access
 *   - https://www.alibabacloud.com/help/en/model-studio/fun-audiochat-client-events
 *   - https://www.alibabacloud.com/help/en/model-studio/qwen-audio-realtime-server-events
 *   - https://www.alibabacloud.com/help/en/model-studio/qwen-audio-realtime-user-guides
 *
 *   - URL:    `wss://<WorkspaceId>.<region>.maas.aliyuncs.com/api-ws/v1/realtime?model=<model>`
 *             (the legacy `dashscope-intl.aliyuncs.com` domain is still
 *             usable; `wsBaseUrl`, `workspaceId` and `region` configure it).
 *   - Auth:   `Authorization: Bearer <key>`; never in the URL.
 *   - Setup:  `session.update` with `instructions`, `voice`,
 *             `turn_detection`, `tools` and `input_audio_transcription`; the
 *             server's defaults arrive with `session.created` (voice
 *             `longanqian_v3.1`, `server_vad` threshold 0.5 / 800 ms of
 *             silence, input transcription `fun-asr`).
 *   - Up:     `input_audio_buffer.append {audio: base64 PCM16LE 16 kHz mono}`
 *             (no ack; the mic streams continuously),
 *             `input_audio_buffer.commit` (push-to-talk only),
 *             `conversation.item.create` (a message, or a
 *             `function_call_output` after a tool call), `response.create`
 *             (push-to-talk or after a tool result), `response.cancel`.
 *   - Down:   `response.audio.delta` (base64 PCM16LE 24 kHz mono),
 *             `response.audio_transcript.delta`/`.done`,
 *             `conversation.item.input_audio_transcription.delta`/`.completed`,
 *             `response.output_item.added` (a `function_call` item),
 *             `response.done` — `status: "completed"` is the NATIVE turn end,
 *             `status: "cancelled"` is a barge-in (the server cancels the
 *             in-flight reply itself in `server_vad`/`smart_turn`/
 *             `smart_turn_v2` when the user speaks) or a client
 *             `response.cancel` — and `error`.
 *
 * Out of contract (documented, not invented):
 *   - `say` is not offered (`say: false`): the API has no client-authored
 *     speech request for this model.
 *   - Tools are frozen at `session.update` (`refreshTools: false`): a new
 *     tool list would need a fresh `session.update`, which this provider does
 *     not send mid-session.
 *   - No usage event is documented for this API: `getUsage()` reports the
 *     session's wall seconds and nothing else (no token or audio accounting).
 *   - `input_audio_buffer.commit`/`.clear` are push-to-talk only and ignored
 *     by the server otherwise; this provider only sends `commit` when the
 *     session runs push-to-talk (`turnDetection: null`).
 *   - `conversation.item.ambient_audio_transcription.*` (smart_turn
 *     backchannels, not part of the conversation context) and
 *     `conversation.item.input_audio_transcription.failed` are not surfaced.
 */
import {
  type AudioFrame,
  type RealtimeDuplexCapabilities,
  type RealtimeProvider,
  type VoiceSession,
  type VoiceStartOptions,
  type VoiceUsage,
  makeUsageMeter,
} from "@agentproto/voice"
import { nodeSocketFactory, qwenRealtimeUrl, type QwenTransport } from "./transport.js"

/** The realtime model this provider talks to. */
export const DEFAULT_REALTIME_MODEL = "qwen-audio-3.1-realtime-flash"

/** Languages `qwen-audio-3.1` realtime is published for. */
export const QWEN_LANGUAGES = ["de", "en", "es", "fr", "id", "it", "ja", "ko", "pt", "ru", "zh", "th", "vi", "ar"] as const

/** Input audio is fixed by the API: PCM16LE mono 16 kHz, base64-framed. */
const INPUT_RATE = 16_000
/** Output audio is fixed by the API: PCM16LE mono 24 kHz, no WAV header. */
const OUTPUT_RATE = 24_000

export interface QwenTurnDetection {
  type: "server_vad" | "smart_turn" | "smart_turn_v2"
  /** Activation threshold, 0 to 1 (`server_vad`). */
  threshold?: number
  /** Silence that ends the turn, in ms. */
  silenceMs?: number
}

export interface QwenRealtimeConfig extends QwenTransport {
  apiKey?: string | (() => string | undefined)
  /** Default: `qwen-audio-3.1-realtime-flash`. */
  modelId?: string
  /**
   * Default: the server's `longanqian_v3.1` (the `voice` field is then omitted
   * from `session.update`). A `VoiceStartOptions.voiceId` wins.
   */
  voiceId?: string
  /** `VOICE_PROVIDER` value that selects this engine. Default `qwen-realtime`. */
  id?: string
  /**
   * Turn detection of the session. Default: `smart_turn_v2` (recommended by
   * the docs: filters backchannels and noises, which do not take the turn).
   * `server_vad` is the server's own default; `null` is push-to-talk
   * (`turn_detection: null` in `session.update`, turns driven by `commit()`).
   */
  turnDetection?: QwenTurnDetection | null
}

/** `turn_detection` of `session.update` for a configuration. */
export function turnDetectionPayload(td: QwenTurnDetection | undefined): Record<string, unknown> {
  if (!td) return { type: "smart_turn_v2" }
  // `threshold` and `silence_duration_ms` are documented for server_vad only.
  if (td.type !== "server_vad") return { type: td.type }
  return {
    type: td.type,
    ...(td.threshold !== undefined ? { threshold: td.threshold } : {}),
    ...(td.silenceMs !== undefined ? { silence_duration_ms: td.silenceMs } : {}),
  }
}

interface ServerEvent {
  type: string
  [key: string]: unknown
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined)

function resolveApiKey(cfg: { apiKey?: string | (() => string | undefined) }): string {
  const k = typeof cfg.apiKey === "function" ? cfg.apiKey() : (cfg.apiKey ?? process.env.QWEN_API_KEY ?? process.env.DASHSCOPE_API_KEY)
  if (!k) throw new Error("qwen: no API key (set QWEN_API_KEY)")
  return k
}

export function makeQwenRealtime(cfg: QwenRealtimeConfig = {}): RealtimeProvider {
  const model = () => cfg.modelId ?? DEFAULT_REALTIME_MODEL

  // Declarative duplex descriptor, pure data for hosts and the comparison
  // harness: the mic streams continuously, the server detects the turns
  // (server_vad / smart_turn_v2) and cancels the in-flight reply itself when
  // the user barges in (`response.done status: "cancelled"`). Turn end is a
  // native vendor event (`response.done status: "completed"`). smart_turn_v2
  // filters backchannels and noises (they surface as ambient transcription
  // only), so a user interjection that is not speech does not take the turn;
  // model backchannels are not documented for this API.
  const duplex: RealtimeDuplexCapabilities = {
    duplexMode: "vadTurns",
    listensWhileSpeaking: true,
    userInterjectionsTakeTurn: false,
    modelInterjections: false,
    interruption: "server",
    serverCancel: true,
    turnEnd: "native",
    transcription: "native",
    contextInjection: true,
    tools: "native",
    languages: QWEN_LANGUAGES,
    audio: {
      input: [{ encoding: "audio/pcm", sampleRate: INPUT_RATE }],
      output: [{ encoding: "audio/pcm", sampleRate: OUTPUT_RATE }],
    },
    transport: ["websocket"],
    voices: { catalog: true, cloning: true },
    vad: "server",
  }

  return {
    slug: "qwen",
    capabilities: {
      id: cfg.id ?? "qwen-realtime",
      serverVad: true,
      interruption: true,
      functionCalling: true,
      say: false,
      // Tools are frozen at session.update; this provider sends no mid-session
      // session.update with a new tool list.
      refreshTools: false,
      languages: QWEN_LANGUAGES,
      inputSampleRates: [INPUT_RATE],
      outputSampleRate: OUTPUT_RATE,
      duplex,
    },

    async start(opts: VoiceStartOptions): Promise<VoiceSession> {
      const apiKey = resolveApiKey(cfg)
      const socketFactory = cfg.socket ?? nodeSocketFactory
      const { emit, hooks } = opts
      const url = qwenRealtimeUrl(model(), cfg)
      const meter = makeUsageMeter("realtime")

      let systemPrompt: string | undefined
      try {
        systemPrompt = await hooks.getSystemPrompt?.()
      } catch {
        systemPrompt = undefined
      }
      let tools: Awaited<ReturnType<NonNullable<typeof hooks.getTools>>> | undefined
      try {
        tools = await hooks.getTools?.()
      } catch {
        tools = undefined
      }

      let closed = false
      let isOpen = false
      let seq = 0
      let responseActive = false
      // One interrupt per response: the cancelled response.done emits it once.
      let interruptEmitted = false
      // A response that called a tool does not complete the assistant turn:
      // responseComplete fires from the response that speaks after the result.
      let responseHadToolCall = false
      // Each function call is dispatched once, whichever event carried it.
      const dispatchedCalls = new Set<string>()
      const pending: string[] = []
      const sock = socketFactory(url, { headers: { Authorization: `Bearer ${apiKey}` } })
      const send = (obj: unknown) => {
        const s = JSON.stringify(obj)
        if (isOpen) sock.send(s)
        else pending.push(s)
      }

      const voice = opts.voiceId ?? cfg.voiceId
      const sessionUpdate = () => {
        const session: Record<string, unknown> = {
          ...(systemPrompt ? { instructions: systemPrompt } : {}),
          ...(voice ? { voice } : {}),
          turn_detection: cfg.turnDetection === null ? null : turnDetectionPayload(cfg.turnDetection ?? undefined),
          input_audio_transcription: { model: "fun-asr", ...(opts.language ? { language: opts.language } : {}) },
          ...(tools && tools.length > 0
            ? {
                tools: tools.map(t => ({
                  type: "function",
                  function: { name: t.name, ...(t.description ? { description: t.description } : {}), parameters: t.parameters },
                })),
              }
            : {}),
        }
        return { type: "session.update", session }
      }

      sock.on("open", () => {
        isOpen = true
        // session.update goes first; the server applies it before any audio.
        sock.send(JSON.stringify(sessionUpdate()))
        for (const s of pending.splice(0)) sock.send(s)
      })
      sock.on("message", data => {
        if (closed) return
        let ev: ServerEvent
        try {
          ev = JSON.parse(data)
        } catch (err) {
          emit.error(err as Error)
          return
        }
        switch (ev.type) {
          case "session.created":
          case "session.updated":
          case "response.content_part.added": {
            break
          }
          case "input_audio_buffer.speech_started":
          case "input_audio_buffer.speech_stopped":
          case "input_audio_buffer.committed":
          case "input_audio_buffer.cleared": {
            // Internal note only: the server tells whose turn it is, and it
            // cancels the in-flight reply itself on a barge-in (the
            // `response.done status: "cancelled"` below reports the cut).
            // Clearing the host's local playback buffer on speech_started is
            // the host's job, not the provider's.
            break
          }
          case "conversation.item.input_audio_transcription.delta": {
            const text = str(ev.text)
            if (text) emit.userTranscript(text, false)
            break
          }
          case "conversation.item.input_audio_transcription.completed": {
            const text = str(ev.transcript)
            if (text) {
              emit.userTranscript(text, true)
              void hooks.onTranscript?.({ role: "user", text, finalizedAt: Date.now() })?.catch(() => undefined)
            }
            break
          }
          case "response.created": {
            responseActive = true
            interruptEmitted = false
            responseHadToolCall = false
            break
          }
          case "response.output_item.added": {
            const item = (ev.item ?? {}) as { type?: string; call_id?: string; name?: string; arguments?: string }
            if (item.type !== "function_call") break
            responseHadToolCall = true
            // The arguments may already be complete here; if they are not,
            // response.done's output walk dispatches the call.
            if (item.arguments) {
              void dispatchToolCall({ call_id: str(item.call_id) ?? "", name: str(item.name) ?? "", arguments: item.arguments })
            }
            break
          }
          case "response.audio.delta": {
            const delta = str(ev.delta)
            if (!delta) break
            const bytes = Buffer.from(delta, "base64")
            const even = bytes.byteLength - (bytes.byteLength % 2)
            if (even > 0) {
              emit.audio({
                pcm16: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + even) as ArrayBuffer,
                sampleRate: OUTPUT_RATE,
                sequenceNumber: seq++,
              })
            }
            break
          }
          case "response.audio_transcript.delta": {
            const delta = str(ev.delta)
            if (delta) emit.assistantTranscript(delta, false)
            break
          }
          case "response.audio_transcript.done": {
            const text = str(ev.transcript)
            if (text) {
              emit.assistantTranscript(text, true)
              void hooks.onTranscript?.({ role: "assistant", text, finalizedAt: Date.now() })?.catch(() => undefined)
            }
            break
          }
          case "response.done": {
            const response = (ev.response ?? {}) as {
              status?: string
              output?: Array<{ type?: string; call_id?: string; name?: string; arguments?: string }>
            }
            const outputs = Array.isArray(response.output) ? response.output : []
            for (const out of outputs) {
              if (typeof out === "object" && out !== null && out.type === "function_call") {
                responseHadToolCall = true
                void dispatchToolCall({ call_id: str(out.call_id) ?? "", name: str(out.name) ?? "", arguments: str(out.arguments) ?? "" })
              }
            }
            responseActive = false
            if (response.status === "cancelled") {
              // Barge-in or a client response.cancel: the turn was cut.
              if (!interruptEmitted) {
                interruptEmitted = true
                emit.interrupt()
              }
            } else if (!responseHadToolCall) {
              // Native turn end. A tool-call-only response does not complete
              // the turn: responseComplete fires from the response that
              // speaks after the tool result (conversation.item.create +
              // response.create below).
              emit.responseComplete()
            }
            break
          }
          case "error": {
            const err = (ev.error ?? {}) as { message?: string }
            emit.error(new Error(`qwen realtime: ${err.message ?? "error"}`))
            break
          }
          default:
            // ambient_audio_transcription (smart_turn backchannels),
            // input_audio_transcription.failed, item retrieval ...: not part
            // of the contract.
            break
        }
      })
      sock.on("error", err => {
        if (!closed) emit.error(err)
      })
      sock.on("close", () => {
        closed = true
      })

      async function dispatchToolCall(call: { call_id: string; name: string; arguments: string }) {
        if (closed || !call.name) return
        if (call.call_id && dispatchedCalls.has(call.call_id)) return
        if (call.call_id) dispatchedCalls.add(call.call_id)
        let args: unknown
        try {
          args = JSON.parse(call.arguments || "{}")
        } catch (err) {
          emit.toolCallEnd(call.name, { error: (err as Error).message })
          send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: call.call_id, output: JSON.stringify({ error: "bad_arguments" }) } })
          send({ type: "response.create" })
          return
        }
        emit.toolCallStart(call.name, args)
        try {
          const result = (await hooks.onToolCall?.(call.name, args)) ?? null
          emit.toolCallEnd(call.name, result)
          send({
            type: "conversation.item.create",
            item: { type: "function_call_output", call_id: call.call_id, output: typeof result === "string" ? result : JSON.stringify(result) },
          })
          send({ type: "response.create" })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          emit.toolCallEnd(call.name, { error: msg })
          send({
            type: "conversation.item.create",
            item: { type: "function_call_output", call_id: call.call_id, output: JSON.stringify({ error: msg }) },
          })
          send({ type: "response.create" })
        }
      }

      const session: VoiceSession = {
        engine: "realtime",
        capabilities: {
          serverVad: true,
          interruption: true,
          functionCalling: true,
          say: false,
          languages: QWEN_LANGUAGES,
          duplex,
        },
        pushAudio(frame: AudioFrame) {
          if (closed) return
          send({ type: "input_audio_buffer.append", audio: Buffer.from(frame.pcm16).toString("base64") })
        },
        async commit() {
          if (closed) return
          // The server detects turns itself in server_vad / smart_turn modes;
          // only a push-to-talk session (turn_detection: null) drives them.
          if (cfg.turnDetection !== null) return
          send({ type: "input_audio_buffer.commit" })
          send({ type: "response.create" })
        },
        async interrupt() {
          if (closed || !responseActive) return
          // The server cancels the in-flight reply and answers with a
          // `response.done status: "cancelled"`, which reports the interrupt.
          // Idle interrupt is a no-op: the API errors when no inference runs.
          send({ type: "response.cancel" })
        },
        async injectContext(text: string, role = "user") {
          if (closed) return
          // A conversation item and nothing else: no response.create, so the
          // model does not answer. Role mapping: the API's message roles are
          // user / system / model; an assistant item carries `output_text`,
          // the others `input_text`.
          send({
            type: "conversation.item.create",
            item: {
              type: "message",
              role: role === "assistant" ? "model" : role,
              content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
            },
          })
        },
        getUsage: (): VoiceUsage => meter.snapshot(),
        async close() {
          if (closed) {
            meter.seal()
            return
          }
          closed = true
          meter.seal()
          // This API has no session.close event: just close the socket.
          sock.close(1000)
        },
      }
      return session
    },
  }
}
