/**
 * Groq speech-to-text: the OpenAI-compatible Whisper file API,
 * `POST https://api.groq.com/openai/v1/audio/transcriptions` (multipart form:
 * `file`, `model`, optional `language`, `response_format: "verbose_json"`).
 * Raw PCM is wrapped in a WAV container first. Groq has no streaming
 * transcription endpoint, so only the file path is offered.
 */
import { openAsBlob } from "node:fs"
import { extname } from "node:path"

import { VOICE_DEFAULTS, type SttFileInput, type SttProvider, type SttResult } from "@agentproto/voice"

export const DEFAULT_BASE_URL = "https://api.groq.com"
export const DEFAULT_STT_MODEL = VOICE_DEFAULTS.providers.groq.sttFileModel.value

export interface GroqSttConfig {
  /** Read lazily at each call. Default: `process.env.GROQ_API_KEY`. */
  apiKey?: string | (() => string | undefined)
  modelId?: string
  /** Default: global `fetch`. */
  fetch?: typeof fetch
  /** Default: `https://api.groq.com`. */
  baseUrl?: string
}

export function resolveApiKey(cfg: { apiKey?: string | (() => string | undefined) }): string {
  const k = typeof cfg.apiKey === "function" ? cfg.apiKey() : (cfg.apiKey ?? process.env.GROQ_API_KEY)
  if (!k) throw new Error("groq: no API key (set GROQ_API_KEY)")
  return k
}

/** Minimal RIFF/WAVE header for raw mono PCM16. */
export function wavFromPcm16(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const out = new Uint8Array(44 + pcm.byteLength)
  const view = new DataView(out.buffer)
  out.set([0x52, 0x49, 0x46, 0x46], 0) // "RIFF"
  view.setUint32(4, 36 + pcm.byteLength, true)
  out.set([0x57, 0x41, 0x56, 0x45], 8) // "WAVE"
  out.set([0x66, 0x6d, 0x74, 0x20], 12) // "fmt "
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  out.set([0x64, 0x61, 0x74, 0x61], 36) // "data"
  view.setUint32(40, pcm.byteLength, true)
  out.set(pcm, 44)
  return out
}

export function makeGroqStt(cfg: GroqSttConfig = {}): SttProvider {
  const model = () => cfg.modelId ?? DEFAULT_STT_MODEL

  return {
    slug: "groq",
    get models() {
      return { file: model() }
    },
    capabilities: {
      streaming: false,
      file: true,
      partials: false,
      serverEndpointing: false,
      manualCommit: false,
      languages: [],
      sampleRates: [],
      // https://console.groq.com/docs/speech-to-text ("Max File Size 25 MB (free tier), 100MB (dev tier)")
      maxFileBytes: 25 * 1024 * 1024,
    },

    async openStream(): Promise<never> {
      throw new Error("groq stt: no streaming endpoint; use the file API")
    },

    async transcribe(input: SttFileInput, opts?: { language?: string; signal?: AbortSignal }): Promise<SttResult> {
      const apiKey = resolveApiKey(cfg)
      const f = cfg.fetch ?? fetch
      let bytes = input.bytes
      let contentType = input.mimeType
      if (input.mimeType === "audio/pcm") {
        if (!input.sampleRate) throw new Error("groq stt: sampleRate is required for audio/pcm")
        if (!bytes) throw new Error("groq stt: audio/pcm requires bytes")
        bytes = wavFromPcm16(bytes, input.sampleRate)
        contentType = "audio/wav"
      }
      // The API picks the format from the file extension.
      const extFromMime = contentType.split("/")[1]?.split(";")[0] ?? "bin"
      const extFromPath = input.filePath ? extname(input.filePath).replace(/^\./, "") : ""
      const ext = (extFromPath || extFromMime || "bin")
      const fileName = `audio.${ext === "mpeg" ? "mp3" : ext}`
      let file: Blob
      if (bytes) {
        file = new File([bytes as BlobPart], fileName, { type: contentType })
      } else if (input.filePath) {
        file = await openAsBlob(input.filePath, { type: contentType })
      } else {
        throw new Error("groq stt: either bytes or filePath is required")
      }
      const form = new FormData()
      form.set("file", file instanceof File ? file : new File([file], fileName, { type: contentType }))
      form.set("model", model())
      form.set("response_format", "verbose_json")
      if (opts?.language) form.set("language", opts.language)
      const res = await f(`${cfg.baseUrl ?? DEFAULT_BASE_URL}/openai/v1/audio/transcriptions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      } as RequestInit)
      if (!res.ok) throw new Error(`groq stt: HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 160)}`)
      const r = (await res.json()) as { text?: string; duration?: number; language?: string }
      return { text: r.text ?? "", durationSeconds: r.duration }
    },
  }
}
