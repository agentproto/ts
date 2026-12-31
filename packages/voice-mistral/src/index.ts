import { defineVoiceProvider, type VoiceProvider } from "@agentproto/voice"
import { makeMistralStt, type MistralSttConfig } from "./stt.js"
import { makeMistralTts, type MistralTtsConfig } from "./tts.js"

export {
  makeMistralStt,
  resolveApiKey,
  wavFromPcm16,
  DEFAULT_BASE_URL,
  DEFAULT_STT_MODEL,
  STT_LANGUAGES,
  type MistralSttConfig,
} from "./stt.js"
export {
  makeMistralTts,
  DEFAULT_TTS_MODEL,
  TTS_SAMPLE_RATE,
  TTS_LANGUAGES,
  TTS_FORMATS,
  type MistralTtsConfig,
  type MistralTtsFormat,
} from "./tts.js"

export interface MistralProviderConfig {
  apiKey?: string | (() => string | undefined)
  fetch?: typeof fetch
  baseUrl?: string
  stt?: Omit<MistralSttConfig, "apiKey" | "fetch" | "baseUrl">
  tts?: Omit<MistralTtsConfig, "apiKey" | "fetch" | "baseUrl">
}

/** Build the provider; the key is read lazily, at each call, from `MISTRAL_API_KEY` unless given. */
export function createMistralProvider(cfg: MistralProviderConfig = {}): VoiceProvider {
  return defineVoiceProvider({
    slug: "mistral",
    name: "Mistral",
    env: { apiKey: "MISTRAL_API_KEY" },
    stt: makeMistralStt({
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      ...(cfg.fetch ? { fetch: cfg.fetch } : {}),
      ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
      ...cfg.stt,
    }),
    tts: makeMistralTts({
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      ...(cfg.fetch ? { fetch: cfg.fetch } : {}),
      ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
      ...cfg.tts,
    }),
  })
}

/** The default provider instance: key from the environment. */
export const mistral: VoiceProvider = createMistralProvider()
export default mistral
