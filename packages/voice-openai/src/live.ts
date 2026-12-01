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
 *             `session.close`.
 *   - Down:   `session.output_audio.delta { delta: base64 }`,
 *             `session.input_transcript.delta { delta }`,
 *             `session.output_transcript.delta { delta }`,
 *             `session.usage.updated { usage: { seconds } }` (cumulative),
 *             `session.closed { reason, usage: { seconds } }`, `error`.
 *
 * Out of contract (documented, not invented):
 *   - There is no turn-end event: a turn is closed after `turnQuietMs` without
 *     output (see the config), which is a heuristic of this provider.
 *   - There is no client event that cancels the model's speech: `interrupt()`
 *     drops the audio locally; the model manages barge-in on its own.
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
  type AudioFrame,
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

interface ServerEvent {
  type: string
  [key: string]: unknown
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined)

export function makeOpenAILive(cfg: OpenAILiveConfig = {}): RealtimeProvider {
  const model = () => cfg.modelId ?? D.liveModel.value
  const rate = cfg.sampleRate ?? D.liveSampleRate.value
  const quietMs = cfg.turnQuietMs ?? 1500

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
    },

    async start(opts: VoiceStartOptions): Promise<VoiceSession> {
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
      let quietTimer: ReturnType<typeof setTimeout> | undefined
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
      const armQuiet = () => {
        if (quietTimer) clearTimeout(quietTimer)
        quietTimer = setTimeout(() => {
          quietTimer = undefined
          if (closed) return
          dropping = false
          endAssistantTurn(false)
          finalizeUser()
        }, quietMs)
        ;(quietTimer as { unref?: () => void }).unref?.()
      }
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
            armQuiet()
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
            armQuiet()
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
            armQuiet()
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
        if (quietTimer) clearTimeout(quietTimer)
        resolveClosed?.()
      })

      const session: VoiceSession = {
        engine: "realtime",
        capabilities: { serverVad: true, interruption: true, functionCalling: false, say: true, languages: [] },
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
          armQuiet()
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
          if (quietTimer) clearTimeout(quietTimer)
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
