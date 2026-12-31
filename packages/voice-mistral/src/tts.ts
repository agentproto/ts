/**
 * Mistral text-to-speech: Voxtral TTS 3,
 * `POST https://api.mistral.ai/v1/audio/speech` (JSON body: `model`, `input`,
 * `voice_id`, optional `language`, `response_format`). The response carries
 * base64 `audio_data`; this provider decodes it to bytes.
 *
 * Docs read 2026-12-31:
 * https://docs.mistral.ai/studio/audio/text-to-speech/generate-speech
 * https://docs.mistral.ai/studio/audio/text-to-speech/voices
 * https://docs.mistral.ai/studio/audio/specs-and-limits/audio-formats
 * https://docs.mistral.ai/studio/audio/specs-and-limits/languages
 */
import { VOICE_DEFAULTS, type TtsProvider, type TtsResult } from "@agentproto/voice"
import { DEFAULT_BASE_URL, resolveApiKey } from "./stt.js"

export const DEFAULT_TTS_MODEL = VOICE_DEFAULTS.providers.mistral.ttsModel.value
/** Generated speech is mono at 24 kHz (audio formats page). */
export const TTS_SAMPLE_RATE = 24_000

/** The 39 base language codes Voxtral TTS 3 supports (docs languages page). */
export const TTS_LANGUAGES = [
  "ar", "bg", "yue", "ca", "zh", "hr", "cs", "da", "nl", "en",
  "fil", "fi", "fr", "de", "el", "hi", "hu", "is", "id", "it",
  "ja", "ko", "lv", "lb", "no", "pl", "pt", "ro", "ru", "sk",
  "sl", "es", "sv", "ta", "th", "tr", "uk", "ur", "vi",
] as const

export const TTS_FORMATS = ["mp3", "wav", "pcm", "flac", "opus"] as const
export type MistralTtsFormat = (typeof TTS_FORMATS)[number]

const MIME_TYPES: Record<MistralTtsFormat, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  pcm: "audio/pcm",
  flac: "audio/flac",
  opus: "audio/ogg",
}

export interface MistralTtsConfig {
  /** Read lazily at each call. Default: `process.env.MISTRAL_API_KEY`. */
  apiKey?: string | (() => string | undefined)
  modelId?: string
  /** Default voice for calls that omit `voiceId`. Every Mistral request needs one. */
  voiceId?: string
  /** Default `pcm` so file-only TTS feeds the cascade (`audio/pcm`, mono 24 kHz). */
  responseFormat?: MistralTtsFormat
  /** Default: global `fetch`. */
  fetch?: typeof fetch
  /** Default: `https://api.mistral.ai`. */
  baseUrl?: string
}

export function makeMistralTts(cfg: MistralTtsConfig = {}): TtsProvider {
  const model = () => cfg.modelId ?? DEFAULT_TTS_MODEL
  const format = () => {
    const f = cfg.responseFormat ?? "pcm"
    if (!(TTS_FORMATS as readonly string[]).includes(f)) {
      throw new Error(`mistral tts: unsupported response format ${f} (one of ${TTS_FORMATS.join(", ")})`)
    }
    return f
  }

  return {
    slug: "mistral",
    get model() {
      return model()
    },
    capabilities: {
      streaming: false,
      file: true,
      chunkedInput: false,
      cancel: false,
      languages: [...TTS_LANGUAGES],
      outputSampleRates: [TTS_SAMPLE_RATE],
    },

    async openStream(): Promise<never> {
      throw new Error("mistral tts: no streaming endpoint; use synthesize()")
    },

    async synthesize(input: {
      text: string
      voiceId?: string
      language?: string
      signal?: AbortSignal
    }): Promise<TtsResult> {
      const apiKey = resolveApiKey(cfg)
      const voiceId = input.voiceId ?? cfg.voiceId
      if (!voiceId) {
        throw new Error("mistral tts: voiceId is required (pass voiceId per call or configure voiceId)")
      }
      const responseFormat = format()
      const f = cfg.fetch ?? fetch
      const res = await f(`${cfg.baseUrl ?? DEFAULT_BASE_URL}/v1/audio/speech`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: model(),
          input: input.text,
          voice_id: voiceId,
          ...(input.language ? { language: input.language } : {}),
          response_format: responseFormat,
        }),
        ...(input.signal ? { signal: input.signal } : {}),
      } as RequestInit)
      if (!res.ok) throw new Error(`mistral tts: HTTP ${res.status}`)
      const r = (await res.json()) as { audio_data?: string }
      if (typeof r.audio_data !== "string") throw new Error("mistral tts: response has no audio_data")
      return {
        bytes: new Uint8Array(Buffer.from(r.audio_data, "base64")),
        mimeType: MIME_TYPES[responseFormat],
      }
    },
  }
}
