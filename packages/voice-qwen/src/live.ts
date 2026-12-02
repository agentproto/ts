/**
 * Qwen Live (`qwen-audio-3.1-live`, Alibaba Cloud Model Studio / QwenCloud) as
 * a `RealtimeProvider`: one WebSocket per session, full duplex with background
 * tasks — the foreground voice model listens while it speaks and hands
 * reasoning to a delegation backend (the client, or a Responses model).
 *
 * Wire protocol, as published in the official Alibaba Cloud Model Studio and
 * QwenCloud docs (checked 2026-12-02):
 *   - https://www.alibabacloud.com/help/en/model-studio/qwen-audio-live-websocket-access
 *   - https://www.alibabacloud.com/help/en/model-studio/qwen-audio-live-client-events
 *   - https://www.alibabacloud.com/help/en/model-studio/qwen-audio-live-server-events
 *   - https://docs.qwencloud.com/developer-guides/speech/qwen-audio-live
 *
 *   - URL:    `wss://<WorkspaceId>.<region>.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-3.1-live`
 *             (QwenCloud, the default without a workspace id:
 *             `wss://ap-southeast-1.maas.qwencloudapi.com/api-ws/v1/live?model=qwen-audio-3.1-live`;
 *             the legacy `/api-ws/v1/realtime` path is deprecated for this
 *             service). The query parameter selects the SERVICE; the
 *             foreground voice model is chosen in `session.update` →
 *             `session.model` (`qwen-audio-3.1-realtime-flash`, the default,
 *             or `qwen-audio-4.0-realtime-preview`).
 *   - Auth:   `Authorization: Bearer <key>`; never in the URL.
 *   - Setup:  `session.update` with `session { model, instructions, voice,
 *             turn_detection { type: "duplex" | "server_vad" }, delegation,
 *             tools, input_audio_format, output_audio_format }`; the server's
 *             defaults arrive with `session.created` (voice `yunshu`; eight
 *             system voices: yunshu, xiaoman, wanfeng, qingyou, poxiao, maiya,
 *             wulong, xuesong).
 *   - Up:     `session.input_audio.append { audio: base64 PCM16LE 16 kHz mono }`
 *             (no ack), `session.input_audio.mute` / `.unmute` (no other
 *             field), `session.item.create` (a message item, or a
 *             `function_call_output` after a frontend function call),
 *             `session.thinking.append` / `session.instruction.append` /
 *             `session.commentary.append { content, delegation_id: null }`,
 *             `response.item.create`, `response.create`, `session.close`
 *             (`event_id` required).
 *   - Down:   `session.output_audio.delta` (base64 PCM16LE 24 kHz mono),
 *             `session.input_transcript.delta` / `session.output_transcript.delta`
 *             `{ delta, start_ms, end_ms }`, `session.event` (a frontend
 *             function call), `response.event` (the delegation backend's
 *             Responses events; `response.completed` ends the backend
 *             response, NOT the spoken turn), the `*.appended` acks,
 *             `session.usage.updated { usage: { seconds } }`,
 *             `session.closed { reason, session, usage: { seconds } }`,
 *             `error`.
 *
 * Out of contract (documented, not invented):
 *   - No turn-end or cancellation event is documented for this service (no
 *     `response.done`, no `response.cancel`, no interrupted event): a turn is
 *     closed by the kit's `createLogicalTurnEnd` after `turnQuietMs` without
 *     model output (the window is armed by `session.output_audio.delta` and
 *     `session.output_transcript.delta`; user transcripts re-arm it too, so
 *     an unanswered utterance still finalizes at the silence), and
 *     `interrupt()` drops the output locally and reports the cut until the
 *     turn goes quiet or the user speaks again (an idle interrupt is a
 *     no-op) — the server is never asked to cancel (`serverCancel: false`).
 *   - `turn_detection: { type: "duplex" }` (the default) is full duplex: the
 *     foreground model keeps listening while it speaks, filters user
 *     interjections itself (they do not take the turn) and handles barge-in
 *     in the stream (`interruption: "inModel"`, `vad: "model"`).
 *   - Tools are delegated (`tools: "delegated"`): background tasks run on the
 *     delegation backend (`{ type: "client" }` by default, or
 *     `{ type: "responses", ... }`); the backend's `response.event` events
 *     are not surfaced. Frontend function calls surface from `session.event`
 *     and their results go back as `session.item.create` `function_call_output`
 *     items; whether the service needs a `response.create` to resume after a
 *     frontend tool result is not documented, and none is sent.
 *   - Languages are not listed on the Live pages: `languages: []`.
 *   - Voice cloning is not documented for the Live service
 *     (`voices: { catalog: true, cloning: false }`).
 *   - `VoiceStartOptions.language` is not sent (no language selector is
 *     documented in `session.update` for this service).
 *   - `session.thinking.append`, `response.item.create` and
 *     `response.create` have no mapping in the kit's session surface and are
 *     not sent.
 *   - Limits: 5 simultaneous WebSocket connections; billed by the second
 *     (`usage.seconds`).
 */
import {
  createLogicalTurnEnd,
  type AudioFrame,
  type RealtimeDuplexCapabilities,
  type RealtimeProvider,
  type VoiceSession,
  type VoiceStartOptions,
  type VoiceUsage,
  type VoiceToolSchema,
  makeUsageMeter,
} from "@agentproto/voice"
import { nodeSocketFactory, qwenLiveUrl, type QwenTransport } from "./transport.js"

/** The Live service this provider talks to (the URL's `model` query parameter). */
export const LIVE_SERVICE_MODEL = "qwen-audio-3.1-live"

/** Default foreground voice model of `session.update` → `session.model`. */
export const DEFAULT_LIVE_FOREGROUND_MODEL = "qwen-audio-3.1-realtime-flash"

/** Default voice of the Live service (the `session.created` default). */
export const DEFAULT_LIVE_VOICE = "yunshu"

/** Input audio is fixed by the service: PCM16LE mono 16 kHz, base64-framed. */
const INPUT_RATE = 16_000
/** Output audio is fixed by the service: PCM16LE mono 24 kHz, no WAV header. */
const OUTPUT_RATE = 24_000
/** The `session.update` audio format selectors of the service. */
const INPUT_AUDIO_FORMAT = "pcm"
const OUTPUT_AUDIO_FORMAT = "pcm"

export interface QwenLiveConfig extends QwenTransport {
  apiKey?: string | (() => string | undefined)
  /**
   * Foreground voice model of `session.update` → `session.model`. Default
   * `qwen-audio-3.1-realtime-flash`; the other published foreground model is
   * `qwen-audio-4.0-realtime-preview`.
   */
  foregroundModel?: string
  /** Default: `yunshu`. A `VoiceStartOptions.voiceId` wins. */
  voiceId?: string
  /** `VOICE_PROVIDER` value that selects this engine. Default `qwen-live`. */
  id?: string
  /**
   * Turn detection of the session. Default `duplex`: the foreground model
   * keeps listening while it speaks and handles barge-in itself. `server_vad`
   * moves turn detection to the server.
   */
  turnDetection?: "duplex" | "server_vad"
  /**
   * The `delegation` of `session.update`: who runs the background tasks.
   * Default `{ type: "client" }`. Pass `{ type: "responses", responses: { ... } }`
   * to delegate to a backend Responses model (its events are not surfaced).
   */
  delegation?: Record<string, unknown>
  /**
   * The Live service sends no turn-end event: the assistant turn is complete
   * (and the user's utterance final) after this much time without output.
   * Default 1500 ms.
   */
  turnQuietMs?: number
  /** How long `close()` waits for `session.closed` (the final usage). Default 2000 ms. */
  closeTimeoutMs?: number
}

/**
 * The session `makeQwenLive` returns: `VoiceSession` plus the Live service's
 * server-side input mute, which carries no payload and is input-only.
 */
export interface QwenLiveSession extends VoiceSession {
  /** Mute the audio input server-side (`session.input_audio.mute`). */
  muteInput(): Promise<void>
  /** Undo `muteInput()` (`session.input_audio.unmute`). */
  unmuteInput(): Promise<void>
}

/** `makeQwenLive`'s provider: same contract, but `start()` returns the richer session. */
export interface QwenLiveProvider extends RealtimeProvider {
  start(opts: VoiceStartOptions): Promise<QwenLiveSession>
}

interface ServerEvent {
  type: string
  [key: string]: unknown
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined)

function resolveApiKey(cfg: { apiKey?: string | (() => string | undefined) }): string {
  const k =
    typeof cfg.apiKey === "function"
      ? cfg.apiKey()
      : (cfg.apiKey ?? process.env.QWEN_LIVE_API_KEY ?? process.env.QWEN_API_KEY ?? process.env.DASHSCOPE_API_KEY)
  if (!k) throw new Error("qwen: no API key (set QWEN_API_KEY)")
  return k
}

/** Map the kit's tool schemas to the service's OpenAI-style `tools` payload. */
function toolsPayload(tools: VoiceToolSchema[]): Array<Record<string, unknown>> {
  return tools.map(t => ({
    type: "function",
    function: { name: t.name, ...(t.description ? { description: t.description } : {}), parameters: t.parameters },
  }))
}

export function makeQwenLive(cfg: QwenLiveConfig = {}): QwenLiveProvider {
  const foreground = () => cfg.foregroundModel ?? DEFAULT_LIVE_FOREGROUND_MODEL
  const quietMs = cfg.turnQuietMs ?? 1500

  // Declarative duplex descriptor, pure data for hosts and the comparison
  // harness: the Live service is full duplex (the foreground model listens
  // while it speaks, `turn_detection: "duplex"`), filters user interjections
  // itself and handles barge-in in the stream. No turn-end or cancellation
  // event is documented, so the kit closes turns logically; model
  // backchannels are not documented for this service. Reasoning (and the
  // backend tool runs) are delegated; frontend function calls are surfaced,
  // but the delegation itself is the host's, hence `tools: "delegated"`.
  const baseDuplex: RealtimeDuplexCapabilities = {
    duplexMode: "full",
    listensWhileSpeaking: true,
    userInterjectionsTakeTurn: false,
    modelInterjections: false,
    interruption: "inModel",
    serverCancel: false,
    turnEnd: "logical",
    transcription: "native",
    contextInjection: true,
    tools: "delegated",
    languages: [],
    audio: {
      input: [{ encoding: "audio/pcm", sampleRate: INPUT_RATE }],
      output: [{ encoding: "audio/pcm", sampleRate: OUTPUT_RATE }],
    },
    transport: ["websocket"],
    voices: { catalog: true, cloning: false },
    vad: "model",
  }
  // The descriptor reflects the configured turn detection, on the provider and
  // on every session it starts: `server_vad` moves turn detection to the
  // server (VAD turns, the model does not listen while it speaks and a user
  // interjection takes the turn); the default `duplex` is the full-duplex
  // foreground model.
  const duplex: RealtimeDuplexCapabilities =
    (cfg.turnDetection ?? "duplex") === "server_vad"
      ? { ...baseDuplex, duplexMode: "vadTurns", listensWhileSpeaking: false, userInterjectionsTakeTurn: true, vad: "server" }
      : baseDuplex

  return {
    slug: "qwen-live",
    capabilities: {
      id: cfg.id ?? "qwen-live",
      serverVad: true,
      interruption: true,
      functionCalling: true,
      say: true,
      // Tools are frozen at session.update; this provider sends no mid-session
      // session.update with a new tool list.
      refreshTools: false,
      // The Live pages do not list the service's languages.
      languages: [],
      inputSampleRates: [INPUT_RATE],
      outputSampleRate: OUTPUT_RATE,
      duplex,
    },

    async start(opts: VoiceStartOptions): Promise<QwenLiveSession> {
      const apiKey = resolveApiKey(cfg)
      const socketFactory = cfg.socket ?? nodeSocketFactory
      const { emit, hooks } = opts
      const url = qwenLiveUrl(LIVE_SERVICE_MODEL, cfg)
      const meter = makeUsageMeter("realtime")
      const turnDetection = cfg.turnDetection ?? "duplex"
      // Same derivation as the provider-level descriptor above.
      const sessionDuplex: RealtimeDuplexCapabilities = duplex

      let systemPrompt: string | undefined
      try {
        systemPrompt = await hooks.getSystemPrompt?.()
      } catch {
        systemPrompt = undefined
      }
      let tools: VoiceToolSchema[] | undefined
      try {
        tools = await hooks.getTools?.()
      } catch {
        tools = undefined
      }

      let closed = false
      let isOpen = false
      let seq = 0
      // session.close requires an event_id; the other client events leave it out.
      let closeSeq = 0
      // The assistant turn in flight, and the user utterance being transcribed.
      let assistantOpen = false
      let assistantText = ""
      let userText = ""
      // After `interrupt()`: drop output until the user speaks again or the turn goes quiet.
      let dropping = false
      // Cumulative billable seconds the vendor reported; the meter gets the increments.
      let vendorSeconds = 0
      let resolveClosed: (() => void) | undefined
      // Each function call is dispatched once, whichever event carried it.
      const dispatchedCalls = new Set<string>()
      const pending: string[] = []
      const sock = socketFactory(url, { headers: { Authorization: `Bearer ${apiKey}` } })
      const send = (obj: unknown) => {
        const s = JSON.stringify(obj)
        if (isOpen) sock.send(s)
        else pending.push(s)
      }

      const finalizeUser = () => {
        if (!userText) return
        const text = userText
        userText = ""
        emit.userTranscript(text, true)
        void hooks.onTranscript?.({ role: "user", text, finalizedAt: Date.now() })?.catch(() => undefined)
      }
      const endAssistantTurn = (cut: boolean) => {
        if (!assistantOpen) return
        assistantOpen = false
        const text = assistantText
        assistantText = ""
        if (cut) return
        emit.assistantTranscript(text, true)
        void hooks.onTranscript?.({ role: "assistant", text, finalizedAt: Date.now() })?.catch(() => undefined)
        emit.responseComplete()
      }
      // The Live service sends no turn-end event: the kit's logical turn end
      // closes a turn after `quietMs` without model output.
      const turnEnd = createLogicalTurnEnd({
        quietMs,
        onTurnEnd: () => {
          if (closed) return
          dropping = false
          endAssistantTurn(false)
          finalizeUser()
        },
      })
      const openAssistantTurn = () => {
        if (assistantOpen) return
        assistantOpen = true
        assistantText = ""
        // The user's utterance is final once the assistant starts to answer.
        finalizeUser()
      }
      const addVendorSeconds = (total: unknown) => {
        if (typeof total !== "number" || !Number.isFinite(total) || total <= vendorSeconds) return
        meter.addRealtime(cfg.id ?? "qwen-live", { audioSeconds: total - vendorSeconds }, foreground())
        vendorSeconds = total
      }

      sock.on("open", () => {
        isOpen = true
        // session.update goes first; the server applies it before any audio.
        sock.send(
          JSON.stringify({
            type: "session.update",
            session: {
              model: foreground(),
              ...(systemPrompt ? { instructions: systemPrompt } : {}),
              voice: opts.voiceId ?? cfg.voiceId ?? DEFAULT_LIVE_VOICE,
              turn_detection: { type: turnDetection },
              delegation: cfg.delegation ?? { type: "client" },
              ...(tools && tools.length > 0 ? { tools: toolsPayload(tools) } : {}),
              input_audio_format: INPUT_AUDIO_FORMAT,
              output_audio_format: OUTPUT_AUDIO_FORMAT,
            },
          }),
        )
        for (const s of pending.splice(0)) sock.send(s)
      })
      sock.on("message", data => {
        if (closed && !resolveClosed) return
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
          case "session.input_audio.muted":
          case "session.input_audio.unmuted":
          case "session.delegation.created": {
            // Internal notes only: the configured session (voice default
            // `yunshu`), the applied updates, the input mute state, a created
            // delegation. Nothing to surface to the host.
            break
          }
          case "session.output_audio.delta": {
            if (dropping) {
              // Dropped output still proves the model is speaking: re-arm
              // the window so the drop only lifts after genuine silence.
              turnEnd.activity()
              break
            }
            const delta = str(ev.delta)
            if (!delta) break
            openAssistantTurn()
            const bytes = Buffer.from(delta, "base64")
            const even = bytes.byteLength - (bytes.byteLength % 2)
            if (even > 0) {
              emit.audio({
                pcm16: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + even) as ArrayBuffer,
                sampleRate: OUTPUT_RATE,
                sequenceNumber: seq++,
              })
            }
            turnEnd.activity()
            break
          }
          case "session.output_transcript.delta": {
            if (dropping) {
              // Same as dropped audio: the model is still speaking.
              turnEnd.activity()
              break
            }
            const delta = str(ev.delta)
            if (!delta) break
            openAssistantTurn()
            assistantText += delta
            emit.assistantTranscript(delta, false)
            turnEnd.activity()
            break
          }
          case "session.input_transcript.delta": {
            const delta = str(ev.delta)
            if (!delta) break
            dropping = false
            userText += delta
            // Partials are deltas, like the other realtime providers; the
            // final carries the whole utterance once the turn closes.
            emit.userTranscript(delta, false)
            turnEnd.activity()
            break
          }
          case "session.event": {
            // Frontend function calls ride in session.event's item.
            const event = (ev.event ?? {}) as { item?: { type?: string; call_id?: string; name?: string; arguments?: string } }
            const item = event.item
            if (item && item.type === "function_call") {
              void dispatchToolCall({ call_id: str(item.call_id) ?? "", name: str(item.name) ?? "", arguments: str(item.arguments) ?? "" })
            }
            break
          }
          case "session.usage.updated": {
            addVendorSeconds((ev.usage as { seconds?: unknown } | undefined)?.seconds)
            break
          }
          case "session.closed": {
            addVendorSeconds((ev.usage as { seconds?: unknown } | undefined)?.seconds)
            resolveClosed?.()
            break
          }
          case "error": {
            const err = (ev.error ?? {}) as { message?: string }
            emit.error(new Error(`qwen live: ${err.message ?? "error"}`))
            break
          }
          default:
            // The *.appended acks, response.event (the delegation backend's
            // Responses events), session.event items that are not function
            // calls ...: not part of the contract.
            break
        }
      })
      sock.on("error", err => {
        if (!closed) emit.error(err)
      })
      sock.on("close", () => {
        closed = true
        turnEnd.close()
        resolveClosed?.()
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
          send({ type: "session.item.create", item: { type: "function_call_output", call_id: call.call_id, output: JSON.stringify({ error: "bad_arguments" }) } })
          return
        }
        emit.toolCallStart(call.name, args)
        try {
          const result = (await hooks.onToolCall?.(call.name, args)) ?? null
          emit.toolCallEnd(call.name, result)
          send({
            type: "session.item.create",
            item: { type: "function_call_output", call_id: call.call_id, output: typeof result === "string" ? result : JSON.stringify(result) },
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          emit.toolCallEnd(call.name, { error: msg })
          send({
            type: "session.item.create",
            item: { type: "function_call_output", call_id: call.call_id, output: JSON.stringify({ error: msg }) },
          })
        }
      }

      const session: QwenLiveSession = {
        engine: "realtime",
        capabilities: { serverVad: true, interruption: true, functionCalling: true, say: true, languages: [], duplex: sessionDuplex },
        pushAudio(frame: AudioFrame) {
          if (closed) return
          send({ type: "session.input_audio.append", audio: Buffer.from(frame.pcm16).toString("base64") })
        },
        async commit() {
          // The foreground model detects the turns itself (duplex /
          // server_vad); the Live service has no commit event.
        },
        async interrupt() {
          if (closed) return
          // No documented event cancels the model's in-flight speech for
          // this service: stop emitting it and report the cut. The server is
          // never asked to cancel. An idle interrupt (no assistant turn
          // open) is a no-op: it must not drop the next reply.
          if (!assistantOpen) return
          endAssistantTurn(true)
          emit.interrupt()
          dropping = true
          // The cut turn is closed above and must not complete at the next
          // quiet period; a fresh window still finalizes the user's
          // utterance at the silence.
          turnEnd.activity()
        },
        async muteInput() {
          if (closed) return
          // Input-only, no payload; the mute does not stop the model's speech.
          send({ type: "session.input_audio.mute" })
        },
        async unmuteInput() {
          if (closed) return
          send({ type: "session.input_audio.unmute" })
        },
        async say(directive: string) {
          if (closed) return
          // Speakable context, spoken by the foreground model in its turn.
          send({ type: "session.commentary.append", content: directive, delegation_id: null })
        },
        async injectContext(text: string, role = "user") {
          if (closed) return
          // Role mapping: a system note is an instruction; a user or assistant
          // note is a silent message item (input_text; the item's roles are
          // the conversation's own). Neither requests a reply.
          if (role === "system") {
            send({ type: "session.instruction.append", content: text, delegation_id: null })
            return
          }
          send({ type: "session.item.create", item: { type: "message", role, content: [{ type: "input_text", text }] } })
        },
        getUsage: (): VoiceUsage => meter.snapshot(),
        async close() {
          if (closed) {
            meter.seal()
            return
          }
          turnEnd.close()
          // Ask the service to close (session.close requires an event_id)
          // and wait for session.closed's final usage, bounded.
          const done = new Promise<void>(resolve => {
            resolveClosed = resolve
            const t = setTimeout(resolve, cfg.closeTimeoutMs ?? 2000)
            ;(t as { unref?: () => void }).unref?.()
          })
          closed = true
          if (isOpen) sock.send(JSON.stringify({ type: "session.close", event_id: `qwen-live-close-${++closeSeq}` }))
          await done
          // The close finished: only session.closed was accepted while it was
          // in flight; everything the server still says afterwards is noise.
          resolveClosed = undefined
          meter.seal()
          sock.close(1000)
        },
      }
      return session
    },
  }
}
