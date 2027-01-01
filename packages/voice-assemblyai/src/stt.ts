/**
 * AssemblyAI speech-to-text: Universal Streaming v3 over
 * `wss://streaming.assemblyai.com/v3/ws` (binary PCM frames up, JSON control
 * frames, `Turn` messages down with `end_of_turn` marking a final), and the
 * file REST API (`POST /v2/upload`, then `POST /v2/transcript` polled at
 * `GET /v2/transcript/:id`).
 *
 * Protocol read from assemblyai.com/docs on 2026-11-21: the key goes in the
 * `Authorization` header (raw key; `Bearer` also accepted), session
 * parameters go in the query string (`sample_rate`, `encoding`,
 * `language_codes`, `speech_model`, ...). The server sends `Begin` first;
 * the client sends binary audio frames, `{"type":"ForceEndpoint"}` for a
 * final on demand, `{"type":"Terminate"}` to end. `Turn` with
 * `end_of_turn: true` is a final, `end_of_turn: false` a partial.
 */
import { VOICE_DEFAULTS, type AudioFrame, type SttFileInput, type SttFileOptions, type SttProvider, type SttResult, type SttSegment, type SttStream, type SttStreamOptions, type SttWord } from "@agentproto/voice"
import { DEFAULT_BASE_URL, DEFAULT_WS_BASE_URL, nodeSocketFactory, type AssemblyAITransport } from "./transport.js"

const D = VOICE_DEFAULTS.providers.assemblyai

export interface AssemblyAISttConfig extends AssemblyAITransport {
  /** Read lazily at each call. Default: `process.env.ASSEMBLYAI_API_KEY`. */
  apiKey?: string | (() => string | undefined)
  /** `speech_model` query parameter. Default: omitted (server default). */
  speechModel?: string
  /** Poll interval for the file transcript. Default 500 ms. */
  pollMs?: number
}

export function resolveApiKey(cfg: { apiKey?: string | (() => string | undefined) }): string {
  const k = typeof cfg.apiKey === "function" ? cfg.apiKey() : (cfg.apiKey ?? process.env.ASSEMBLYAI_API_KEY)
  if (!k) throw new Error("assemblyai: no API key (set ASSEMBLYAI_API_KEY)")
  return k
}

/** Minimal RIFF/WAVE header for raw mono PCM16 (the file API sniffs containers, not raw PCM). */
export function wavFromPcm16(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const header = new Uint8Array(44)
  const view = new DataView(header.buffer)
  header.set([0x52, 0x49, 0x46, 0x46], 0) // "RIFF"
  view.setUint32(4, 36 + pcm.byteLength, true)
  header.set([0x57, 0x41, 0x56, 0x45], 8) // "WAVE"
  header.set([0x66, 0x6d, 0x74, 0x20], 12) // "fmt "
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // byte rate
  view.setUint16(32, 2, true) // block align
  view.setUint16(34, 16, true) // bits per sample
  header.set([0x64, 0x61, 0x74, 0x61], 36) // "data"
  view.setUint32(40, pcm.byteLength, true)
  const out = new Uint8Array(44 + pcm.byteLength)
  out.set(header, 0)
  out.set(pcm, 44)
  return out
}

interface RawWord {
  text?: unknown
  start?: unknown
  end?: unknown
  confidence?: unknown
  speaker?: unknown
}

interface RawUtterance {
  text?: unknown
  start?: unknown
  end?: unknown
  speaker?: unknown
  language?: unknown
  language_code?: unknown
}

interface RawTranscript {
  status?: string
  text?: string
  error?: string
  audio_duration?: number
  audio_duration_seconds?: number
  language_code?: string
  speech_model_used?: string
  language_detection?: boolean
  utterances?: RawUtterance[] | null
  words?: RawWord[] | null
}

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0
const finiteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)

function mapWords(raw: RawWord[] | null | undefined): SttWord[] {
  if (!Array.isArray(raw)) return []
  const out: SttWord[] = []
  for (const w of raw) {
    if (!w || typeof w !== "object" || typeof w.text !== "string" || !finiteNumber(w.start) || !finiteNumber(w.end)) continue
    const word: SttWord = { text: w.text, startMs: w.start, endMs: w.end }
    if (finiteNumber(w.confidence)) word.confidence = w.confidence
    if (nonEmpty(w.speaker)) word.speaker = w.speaker
    out.push(word)
  }
  return out
}

function mapSegments(raw: RawUtterance[] | null | undefined): SttSegment[] {
  if (!Array.isArray(raw)) return []
  const out: SttSegment[] = []
  for (const u of raw) {
    if (!u || typeof u !== "object" || typeof u.text !== "string" || !finiteNumber(u.start) || !finiteNumber(u.end)) continue
    const segment: SttSegment = { text: u.text, startMs: u.start, endMs: u.end }
    if (nonEmpty(u.speaker)) segment.speaker = u.speaker
    if (nonEmpty(u.language_code)) segment.language = u.language_code
    else if (nonEmpty(u.language)) segment.language = u.language
    out.push(segment)
  }
  return out
}

export function makeAssemblyAIStt(cfg: AssemblyAISttConfig = {}): SttProvider {
  const encoding = D.sttEncoding.value

  return {
    slug: "assemblyai",
    get models() {
      const stream = cfg.speechModel ?? D.sttSpeechModel.value
      return stream ? { stream } : {}
    },
    capabilities: {
      streaming: true,
      file: true,
      partials: true,
      serverEndpointing: true,
      manualCommit: true,
      languages: [],
      // Advisory, non-exhaustive: v3 accepts any integer 8000-96000 for pcm_s16le
      // (docs 2026-11-21); these are the common rates we recommend.
      sampleRates: [8000, 16000, 24000, 48000],
      // https://assemblyai.com/docs/getting-started/transcribe-an-audio-file
      // "local files uploaded via /v2/upload up to 2.2 GB" (upload endpoint used by this adapter)
      maxFileBytes: Math.floor(2.2 * 1024 * 1024 * 1024),
    },

    async openStream(opts: SttStreamOptions): Promise<SttStream> {
      const apiKey = resolveApiKey(cfg)
      const socketFactory = cfg.socket ?? nodeSocketFactory
      const params = new URLSearchParams({ sample_rate: String(opts.sampleRate), encoding })
      const model = cfg.speechModel ?? D.sttSpeechModel.value
      if (model) params.set("speech_model", model)
      if (opts.language) params.set("language_codes", opts.language)
      const url = `${cfg.wsBaseUrl ?? DEFAULT_WS_BASE_URL}?${params.toString()}`

      const cbs = {
        partial: [] as Array<(t: { text: string }) => void>,
        final: [] as Array<(t: { text: string }) => void>,
        error: [] as Array<(e: Error) => void>,
        closed: [] as Array<() => void>,
      }
      let closed = false
      let isOpen = false
      const pending: Array<string | Uint8Array> = []
      const sock = socketFactory(url, { headers: { Authorization: apiKey } })
      const send = (data: string | Uint8Array) => {
        if (isOpen) sock.send(data)
        else pending.push(data)
      }
      const finish = () => {
        if (closed) return
        closed = true
        cbs.closed.forEach(cb => cb())
      }

      sock.on("open", () => {
        isOpen = true
        for (const p of pending.splice(0)) sock.send(p)
      })
      sock.on("message", data => {
        if (closed) return
        let m: Record<string, unknown>
        try {
          m = JSON.parse(data)
        } catch (err) {
          cbs.error.forEach(cb => cb(err as Error))
          return
        }
        const type = m.type as string | undefined
        if (type === "Turn") {
          const text = typeof m.transcript === "string" ? m.transcript : ""
          const t = { text }
          if (m.end_of_turn === true) cbs.final.forEach(cb => cb(t))
          else cbs.partial.forEach(cb => cb(t))
        } else if (type === "Termination") {
          finish()
        } else if (type === "Error") {
          const msg = typeof m.error === "string" ? m.error : `assemblyai stt error ${m.error_code ?? type}`
          cbs.error.forEach(cb => cb(new Error(`assemblyai stt: ${msg}`)))
        }
        // Begin, SpeechStarted, Heartbeat: no stream event.
      })
      sock.on("error", err => {
        if (!closed) cbs.error.forEach(cb => cb(err))
      })
      sock.on("close", () => finish())
      opts.signal?.addEventListener("abort", () => stream.close(), { once: true })

      const stream: SttStream = {
        pushAudio(frame: AudioFrame) {
          if (closed) return
          send(new Uint8Array(frame.pcm16))
        },
        commit() {
          if (closed) return
          send(JSON.stringify({ type: "ForceEndpoint" }))
        },
        on(event: string, cb: never) {
          ;(cbs as Record<string, unknown[]>)[event]!.push(cb)
        },
        async close() {
          if (closed) return
          send(JSON.stringify({ type: "Terminate" }))
          // The server answers Termination and closes; do not hang if it does not.
          sock.close(1000)
          finish()
        },
      }
      return stream
    },

    async transcribe(input: SttFileInput, opts?: SttFileOptions): Promise<SttResult> {
      const apiKey = resolveApiKey(cfg)
      const f = cfg.fetch ?? fetch
      const base = cfg.baseUrl ?? DEFAULT_BASE_URL
      const headers = { Authorization: apiKey }
      const language = opts?.language ?? D.sttFileLanguageCode.value
      const speakerLabels = opts?.speakerLabels === true
      const multilingual = opts?.multilingual === true
      if (multilingual && language) {
        throw new Error("assemblyai stt: language cannot be combined with multilingual; omit language to let AssemblyAI detect it")
      }

      let bytes = input.bytes
      let contentType = input.mimeType
      if (input.mimeType === "audio/pcm") {
        if (!input.sampleRate) throw new Error("assemblyai stt: sampleRate is required for audio/pcm")
        if (!input.bytes) throw new Error("assemblyai stt: audio/pcm requires bytes")
        bytes = wavFromPcm16(input.bytes, input.sampleRate)
        contentType = "audio/wav"
      }
      if (!bytes && !input.filePath) throw new Error("assemblyai stt: either bytes or filePath is required")

      // 1. Upload the audio (stream from disk when filePath is provided).
      let uploadBody: BodyInit
      const uploadHeaders: Record<string, string> = { ...headers, "content-type": contentType }
      if (bytes) {
        uploadBody = bytes as BlobPart
      } else {
        const { createReadStream } = await import("node:fs")
        const { stat } = await import("node:fs/promises")
        const { Readable } = await import("node:stream")
        const size = (await stat(input.filePath!)).size
        uploadBody = Readable.toWeb(createReadStream(input.filePath!)) as ReadableStream
        uploadHeaders["content-length"] = String(size)
      }
      const upRes = await f(`${base}/v2/upload`, {
        method: "POST",
        headers: uploadHeaders,
        body: uploadBody,
        duplex: "half",
        ...(opts?.signal ? { signal: opts.signal } : {}),
      } as RequestInit & { duplex?: string })
      if (!upRes.ok) throw new Error(`assemblyai stt: upload HTTP ${upRes.status} ${(await upRes.text().catch(() => "")).slice(0, 160)}`)
      const up = (await upRes.json()) as { upload_url?: string }
      if (!up.upload_url) throw new Error("assemblyai stt: upload returned no upload_url")

      // 2. Create the transcript. Only the requested features are sent;
      // callers without rich flags keep the exact legacy request body.
      const body: Record<string, unknown> = { audio_url: up.upload_url }
      if (multilingual) {
        // AssemblyAI-STT-3.7 handles code switching natively with
        // language_detection; pin it so an older account default (Universal-2,
        // which needs code_switching explicitly) cannot silently downgrade it.
        body.language_detection = true
        body.speech_models = ["assemblyai-stt-3-7"]
      } else if (language) {
        body.language_code = language
      }
      if (speakerLabels) body.speaker_labels = true
      const createRes = await f(`${base}/v2/transcript`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      } as RequestInit)
      if (!createRes.ok) throw new Error(`assemblyai stt: transcript HTTP ${createRes.status} ${(await createRes.text().catch(() => "")).slice(0, 160)}`)
      const created = (await createRes.json()) as { id?: string; status?: string; error?: string }
      if (!created.id) throw new Error("assemblyai stt: transcript returned no id")

      // 3. Poll until completed or error. There is exactly one submitted
      // transcript: capability failures below throw and never resubmit.
      const pollMs = cfg.pollMs ?? 500
      const deadline = Date.now() + 120_000
      for (;;) {
        if (Date.now() > deadline) throw new Error("assemblyai stt: transcript poll timed out")
        await new Promise(r => setTimeout(r, pollMs))
        const res = await f(`${base}/v2/transcript/${created.id}`, {
          method: "GET",
          headers,
          ...(opts?.signal ? { signal: opts.signal } : {}),
        } as RequestInit)
        if (!res.ok) throw new Error(`assemblyai stt: poll HTTP ${res.status}`)
        const t = (await res.json()) as RawTranscript
        if (t.status === "completed") {
          if (multilingual && (t.language_detection !== true || t.speech_model_used !== "assemblyai-stt-3-7")) {
            throw new Error(
              `assemblyai stt: multilingual transcription was requested but the response did not confirm ` +
              `language detection on assemblyai-stt-3-7 (detection=${String(t.language_detection)}, model=${String(t.speech_model_used)})`,
            )
          }
          if (speakerLabels) {
            if (!Array.isArray(t.utterances)) {
              throw new Error("assemblyai stt: speaker separation was requested but the response has no utterances")
            }
            for (const u of t.utterances) {
              if (!nonEmpty(u.speaker)) {
                throw new Error("assemblyai stt: speaker separation was requested but an utterance has no speaker label")
              }
            }
          }
          const result: SttResult = {
            text: t.text ?? "",
            language: t.language_code,
            durationSeconds: t.audio_duration_seconds ?? t.audio_duration,
          }
          if (!speakerLabels && !multilingual) return result
          if (typeof t.speech_model_used === "string" && t.speech_model_used) result.model = t.speech_model_used
          const words = mapWords(t.words)
          if (words.length > 0) result.words = words
          const segments = mapSegments(t.utterances)
          if (segments.length > 0) result.segments = segments
          // AssemblyAI's transcript response does not report a per-transcript
          // cost, so costUsd stays absent instead of being guessed as zero.
          return result
        }
        if (t.status === "error") throw new Error(`assemblyai stt: ${t.error ?? "transcription failed"}`)
      }
    },
  }
}
