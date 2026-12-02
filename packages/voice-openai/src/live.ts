/**
 * OpenAI Live API (`gpt-live-1.1`) as a `RealtimeProvider`: one WebSocket per
 * session on `wss://api.openai.com/v1/live/sessions`.
 *
 * Unlike the Realtime API, the Live API owns the conversation turn: the model
 * listens and speaks by itself and hands reasoning to a backend (a Responses
 * model, or the client). This provider maps what fits the `RealtimeProvider`
 * contract and leaves the rest out on purpose (see "Out of contract").
 *
 * Wire protocol, as published in the Live API reference and exercised against
 * the real endpoint:
 *   - Auth:   `Authorization: Bearer <key>`; no query parameters, the model is
 *             in the first message.
 *   - Setup:  `session.start { session: { model, instructions, audio: { format:
 *             { type: "audio/pcm", rate }, output: { voice } }, delegation } }`;
 *             nothing else is sent before `session.started`.
 *   - Up:     `session.input_audio.append { audio: base64 }` (no ack),
 *             `session.commentary.append` / `session.thinking.append` /
 *             `session.instructions.append { content, delegation_id: null }`,
 *             `session.input_audio.mute` / `session.input_audio.unmute` (no
 *             payload; the mute does not stop speech in progress),
 *             `session.close`.
 *   - Down:   `session.output_audio.delta { delta: base64 }`,
 *             `session.input_transcript.delta { delta }`,
 *             `session.output_transcript.delta { delta }`,
 *             `session.usage.updated { usage: { seconds } }` (cumulative),
 *             `session.closed { reason, usage: { seconds } }`, `error`.
 *
 * Out of contract (documented, not invented):
 *   - There is no turn-end event ("Transcript deltas have no item ID or event
 *     that marks a completed conversational turn"): a turn is closed by the
 *     kit's `createLogicalTurnEnd` after `turnQuietMs` without output (see
 *     the config). The declared descriptor says `turnEnd: "logical"`.
 *   - There is no client event that cancels the model's speech: `interrupt()`
 *     drops the audio locally; the model manages barge-in on its own. The
 *     server never cancels either (`serverCancel: false`).
 *   - Function calling and `hooks.getTools`: tools belong to the delegation
 *     backend (`delegation: { type: "responses", ... }` runs at OpenAI), whose
 *     events are not surfaced here. `hooks.onToolCall` is never called.
 *   - `pushText`: a text user turn needs a Responses delegation
 *     (`response.item.create`), so it is not offered.
 *   - `hooks.loadHistory` is not sent (the history items of `session.start`
 *     are not part of what was exercised).
 */
import {
  VOICE_DEFAULTS,
  createLogicalTurnEnd,
  type AudioFrame,
  type RealtimeDuplexCapabilities,
  type RealtimeProvider,
  type VoiceSession,
  type VoiceStartOptions,
  type VoiceUsage,
  makeUsageMeter,
} from "@agentproto/voice"
import { DEFAULT_WS_BASE_URL, nodeSocketFactory, type OpenAITransport } from "./transport.js"
import { resolveApiKey } from "./stt.js"

const D = VOICE_DEFAULTS.providers.openai

export interface OpenAILiveConfig extends OpenAITransport {
  apiKey?: string | (() => string | undefined)
  /** Default: `VOICE_DEFAULTS.providers.openai.liveModel` (`gpt-live-1.1`). */
  modelId?: string
  /** Default: `marin`. A `VoiceStartOptions.voiceId` wins. */
  voiceId?: string
  /** `VOICE_PROVIDER` value that selects this engine. Default `openai-live`. */
  id?: string
  /** PCM rate of the session, both ways: 16000 or 24000 (default). Fixed at start. */
  sampleRate?: 16_000 | 24_000
  /**
   * The `delegation` of `session.start`: who does the reasoning. Default
   * `{ type: "client" }`. Pass `{ type: "responses", responses: { model, ... } }`
   * to delegate to a Responses model (runs at OpenAI; its tools and events are not surfaced here).
   */
  delegation?: Record<string, unknown>
  /**
   * The Live API sends no turn-end event: the assistant turn is complete (and
   * the user's utterance final) after this much time without output. Default 1500 ms.
   */
  turnQuietMs?: number
  /**
   * Treat a user transcript that starts while the assistant is speaking as a
   * barge-in (`emit.interrupt()`). Off by default: the transcript can lag the
   * speech and arrive after the model already answered. Default false.
   */
  interruptOnUserSpeech?: boolean
  /** How long `close()` waits for `session.closed` (the final usage). Default 2000 ms. */
  closeTimeoutMs?: number
}

/**
 * The session `makeOpenAILive` returns: `VoiceSession` plus the Live API's
 * server-side input mute. Muting is input-only: per the published reference,
 * "Muting input does not cancel backend work or stop generated speech".
 */
export interface OpenAILiveSession extends VoiceSession {
  /** Mute the audio input server-side (`session.input_audio.mute`). */
  muteInput(): Promise<void>
  /** Undo `muteInput()` (`session.input_audio.unmute`). */
  unmuteInput(): Promise<void>
}

/** `makeOpenAILive`'s provider: same contract, but `start()` returns the richer session. */
export interface OpenAILiveProvider extends RealtimeProvider {
  start(opts: VoiceStartOptions): Promise<OpenAILiveSession>
}

interface ServerEvent {
  type: string
  [key: string]: unknown
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined)

export function makeOpenAILive(cfg: OpenAILiveConfig = {}): OpenAILiveProvider {
  const model = () => cfg.modelId ?? D.liveModel.value
  const rate = cfg.sampleRate ?? D.liveSampleRate.value
  const quietMs = cfg.turnQuietMs ?? 1500

  // Declarative duplex descriptor, pure data for hosts and the comparison
  // harness: the Live API is a full-duplex model that listens while it speaks,
  // decides barge-in on its own, and sends no turn-end or cancel event. The
  // reasoning (and any tools) run on the delegation backend, whose events are
  // not surfaced, so `tools: "delegated"` with `functionCalling: false`.
  const duplex: RealtimeDuplexCapabilities = {
    duplexMode: "full",
    listensWhileSpeaking: true,
    userInterjectionsTakeTurn: false,
    modelInterjections: true,
    interruption: "inModel",
    serverCancel: false,
    turnEnd: "logical",
    transcription: "native",
    contextInjection: true,
    tools: "delegated",
    languages: [],
    audio: {
      input: [{ encoding: "audio/pcm", sampleRate: rate }],
      output: [{ encoding: "audio/pcm", sampleRate: rate }],
    },
    transport: ["websocket"],
    voices: { catalog: true, cloning: false },
    vad: "model",
  }

  return {
    slug: "openai-live",
    capabilities: {
      id: cfg.id ?? "openai-live",
      serverVad: true,
      interruption: true,
      functionCalling: false,
      say: true,
      refreshTools: false,
      languages: [],
      inputSampleRates: [rate],
      outputSampleRate: rate,
      duplex,
    },

    async start(opts: VoiceStartOptions): Promise<OpenAILiveSession> {
      // The canonical variable of this provider first, then the shared OpenAI one.
      const apiKey = resolveApiKey({
        apiKey: cfg.apiKey ?? (() => process.env.OPENAI_LIVE_API_KEY || process.env.OPENAI_API_KEY),
      })
      const socketFactory = cfg.socket ?? nodeSocketFactory
      const { emit, hooks } = opts
      const url = `${cfg.wsBaseUrl ?? DEFAULT_WS_BASE_URL}/v1/live/sessions`
      const meter = makeUsageMeter("realtime")

      let systemPrompt: string | undefined
      try {
        systemPrompt = await hooks.getSystemPrompt?.()
      } catch {
        systemPrompt = undefined
      }

      let closed = false
      let started = false
      let seq = 0
      // The assistant turn in flight, and the user utterance being transcribed.
      let assistantOpen = false
      let assistantText = ""
      let userText = ""
      // After `interrupt()`: drop output until the user speaks again or the turn goes quiet.
      let dropping = false
      // Cumulative billable seconds the vendor reported; the meter gets the increments.
      let vendorSeconds = 0
      let resolveClosed: (() => void) | undefined
      const pending: string[] = []
      const sock = socketFactory(url, { headers: { Authorization: `Bearer ${apiKey}` } })

      const send = (obj: unknown) => {
        const s = JSON.stringify(obj)
        if (started) sock.send(s)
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
      // The Live API sends no turn-end event: the kit's logical turn end
      // closes a turn after `quietMs` without model or user activity.
      const turnEnd = createLogicalTurnEnd({
        quietMs,
        onTurnEnd: () => {
          if (closed) return
          dropping = false
          endAssistantTurn(false)
          finalizeUser()
        },
      })
      const addVendorSeconds = (total: unknown) => {
        if (typeof total !== "number" || !Number.isFinite(total) || total <= vendorSeconds) return
        meter.addRealtime("openai-live", { audioSeconds: total - vendorSeconds }, model())
        vendorSeconds = total
      }

      sock.on("open", () => {
        const session: Record<string, unknown> = {
          model: model(),
          ...(systemPrompt ? { instructions: systemPrompt } : {}),
          audio: {
            format: { type: "audio/pcm", rate },
            output: { voice: opts.voiceId ?? cfg.voiceId ?? D.liveVoice.value },
          },
          delegation: cfg.delegation ?? { type: "client" },
        }
        sock.send(JSON.stringify({ type: "session.start", session }))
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
          case "session.started": {
            started = true
            for (const s of pending.splice(0)) sock.send(s)
            break
          }
          case "session.output_audio.delta": {
            if (dropping) break
            const delta = str(ev.delta)
            if (!delta) break
            if (!assistantOpen) {
              assistantOpen = true
              assistantText = ""
              finalizeUser()
            }
            const bytes = Buffer.from(delta, "base64")
            const even = bytes.byteLength - (bytes.byteLength % 2)
            if (even > 0) {
              emit.audio({ pcm16: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + even) as ArrayBuffer, sampleRate: rate, sequenceNumber: seq++ })
            }
            turnEnd.activity()
            break
          }
          case "session.output_transcript.delta": {
            if (dropping) break
            const delta = str(ev.delta)
            if (!delta) break
            if (!assistantOpen) {
              assistantOpen = true
              assistantText = ""
              finalizeUser()
            }
            assistantText += delta
            emit.assistantTranscript(delta, false)
            turnEnd.activity()
            break
          }
          case "session.input_transcript.delta": {
            const delta = str(ev.delta)
            if (!delta) break
            dropping = false
            if (assistantOpen && cfg.interruptOnUserSpeech) {
              endAssistantTurn(true)
              emit.interrupt()
            }
            userText += delta
            // Partials are deltas, like the other realtime providers; the final carries the whole utterance.
            emit.userTranscript(delta, false)
            turnEnd.activity()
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
            const err = (ev.error ?? ev) as { message?: string }
            emit.error(new Error(`openai live: ${err.message ?? "error"}`))
            break
          }
          default:
            // session.updated, *.appended, response.event, session.delegation.created ...: not part of the contract.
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

      const session: OpenAILiveSession = {
        engine: "realtime",
        capabilities: { serverVad: true, interruption: true, functionCalling: false, say: true, languages: [], duplex },
        pushAudio(frame: AudioFrame) {
          if (closed) return
          send({ type: "session.input_audio.append", audio: Buffer.from(frame.pcm16).toString("base64") })
        },
        async commit() {
          // The Live API detects turns itself.
        },
        async interrupt() {
          if (closed) return
          // No client event cancels the model's speech: stop emitting it and report the cut.
          if (assistantOpen) {
            endAssistantTurn(true)
            emit.interrupt()
          }
          dropping = true
          // The cut turn is closed above and must not complete at the next quiet
          // period; a fresh window still finalizes the user's utterance at the silence.
          turnEnd.activity()
        },
        async muteInput() {
          if (closed) return
          // Input-only: this does not stop the model's speech in progress.
          send({ type: "session.input_audio.mute" })
        },
        async unmuteInput() {
          if (closed) return
          send({ type: "session.input_audio.unmute" })
        },
        async say(directive: string) {
          if (closed) return
          // Speakable context, spoken by the model in its turn.
          send({ type: "session.commentary.append", content: directive, delegation_id: null })
        },
        async injectContext(text: string, role = "user") {
          if (closed) return
          // No role-tagged item exists: a system note is an instruction, the rest is silent context.
          send({
            type: role === "system" ? "session.instructions.append" : "session.thinking.append",
            content: text,
            delegation_id: null,
          })
        },
        getUsage: (): VoiceUsage => meter.snapshot(),
        async close() {
          if (closed) {
            meter.seal()
            return
          }
          turnEnd.close()
          // Ask the server to close and wait for the final usage, bounded.
          const done = new Promise<void>(resolve => {
            resolveClosed = resolve
            const t = setTimeout(resolve, cfg.closeTimeoutMs ?? 2000)
            ;(t as { unref?: () => void }).unref?.()
          })
          closed = true
          if (started) sock.send(JSON.stringify({ type: "session.close" }))
          await done
          meter.seal()
          sock.close(1000)
        },
      }
      return session
    },
  }
}
