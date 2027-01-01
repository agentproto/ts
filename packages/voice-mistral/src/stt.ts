/**
 * Mistral speech-to-text: Voxtral file transcription,
 * `POST https://api.mistral.ai/v1/audio/transcriptions` (multipart form:
 * `file`, `model`, optional `language`). Raw PCM is wrapped in a WAV
 * container first. Mistral's realtime transcription is a separate WebSocket
 * API and is not offered by this provider.
 *
 * Docs read 2026-12-31:
 * https://docs.mistral.ai/studio/audio/speech-to-text/transcribe-files
 * https://docs.mistral.ai/studio/audio/specs-and-limits/languages
 * https://docs.mistral.ai/studio/audio/specs-and-limits/limits
 */
import { openAsBlob } from "node:fs"
import { extname } from "node:path"

import { VOICE_DEFAULTS, type SttFileInput, type SttProvider, type SttResult } from "@agentproto/voice"

export const DEFAULT_BASE_URL = "https://api.mistral.ai"
export const DEFAULT_STT_MODEL = VOICE_DEFAULTS.providers.mistral.sttFileModel.value

/** The 54 file-transcription languages listed by the docs (ISO 639-1 plus `yue`). */
export const STT_LANGUAGES = [
  "ar", "bn", "bg", "my", "yue", "ca", "zh", "cs", "da", "nl",
  "en", "et", "tl", "fi", "fr", "de", "el", "gu", "hi", "hu",
  "is", "id", "it", "ja", "kn", "km", "ko", "lv", "lt", "lb",
  "mk", "ms", "ml", "mt", "mr", "no", "or", "fa", "pl", "pt",
  "pa", "ro", "ru", "sr", "sk", "sl", "es", "sv", "ta", "te",
  "th", "tr", "uk", "vi",
] as const

export interface MistralSttConfig {
  /** Read lazily at each call. Default: `process.env.MISTRAL_API_KEY`. */
  apiKey?: string | (() => string | undefined)
  modelId?: string
  /** Default: global `fetch`. */
  fetch?: typeof fetch
  /** Default: `https://api.mistral.ai`. */
  baseUrl?: string
}

export function resolveApiKey(cfg: { apiKey?: string | (() => string | undefined) }): string {
  const k = typeof cfg.apiKey === "function" ? cfg.apiKey() : (cfg.apiKey ?? process.env.MISTRAL_API_KEY)
  if (!k) throw new Error("mistral: no API key (set MISTRAL_API_KEY)")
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

export function makeMistralStt(cfg: MistralSttConfig = {}): SttProvider {
  const model = () => cfg.modelId ?? DEFAULT_STT_MODEL

  return {
    slug: "mistral",
    get models() {
      return { file: model() }
    },
    capabilities: {
      streaming: false,
      file: true,
      partials: false,
      serverEndpointing: false,
      manualCommit: false,
      languages: [...STT_LANGUAGES],
      sampleRates: [],
    },

    async openStream(): Promise<never> {
      throw new Error("mistral stt: no streaming endpoint; use the file API")
    },

    async transcribe(input: SttFileInput, opts?: { language?: string; signal?: AbortSignal }): Promise<SttResult> {
      const apiKey = resolveApiKey(cfg)
      const f = cfg.fetch ?? fetch
      let bytes = input.bytes
      let contentType = input.mimeType
      if (input.mimeType === "audio/pcm") {
        if (!input.sampleRate) throw new Error("mistral stt: sampleRate is required for audio/pcm")
        if (!input.bytes) throw new Error("mistral stt: audio/pcm requires bytes")
        bytes = wavFromPcm16(input.bytes, input.sampleRate)
        contentType = "audio/wav"
      }
      // The API picks the container from the file name.
      const extFromMime = contentType.split("/")[1]?.split(";")[0] ?? "bin"
      const extFromPath = input.filePath ? extname(input.filePath).replace(/^\./, "") : ""
      const ext = extFromPath || extFromMime || "bin"
      const fileName = `audio.${ext === "mpeg" ? "mp3" : ext}`
      let file: Blob
      if (bytes) {
        file = new File([bytes as BlobPart], fileName, { type: contentType })
      } else if (input.filePath) {
        // Streamed from disk, so a large file never sits in memory.
        file = await openAsBlob(input.filePath, { type: contentType })
      } else {
        throw new Error("mistral stt: either bytes or filePath is required")
      }
      const form = new FormData()
      form.set("file", file instanceof File ? file : new File([file], fileName, { type: contentType }))
      form.set("model", model())
      if (opts?.language) form.set("language", opts.language)
      const res = await f(`${cfg.baseUrl ?? DEFAULT_BASE_URL}/v1/audio/transcriptions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      } as RequestInit)
      if (!res.ok) throw new Error(`mistral stt: HTTP ${res.status}`)
      const r = (await res.json()) as {
        text?: string
        language?: string | null
        usage?: { prompt_audio_seconds?: number }
      }
      const durationSeconds = r.usage?.prompt_audio_seconds
      return {
        text: r.text ?? "",
        ...(r.language ? { language: r.language } : {}),
        ...(typeof durationSeconds === "number" ? { durationSeconds } : {}),
      }
    },
  }
}
