import { defineVoiceProvider, type VoiceProvider } from "@agentproto/voice"
import { makeGroqStt, type GroqSttConfig } from "./stt.js"

export { makeGroqStt, wavFromPcm16, DEFAULT_STT_MODEL, type GroqSttConfig } from "./stt.js"

export interface GroqProviderConfig {
  apiKey?: string | (() => string | undefined)
  fetch?: typeof fetch
  baseUrl?: string
  stt?: Omit<GroqSttConfig, "apiKey" | "fetch" | "baseUrl">
}

/** Build the provider; the key is read lazily, at each call, from `GROQ_API_KEY` unless given. */
export function createGroqProvider(cfg: GroqProviderConfig = {}): VoiceProvider {
  return defineVoiceProvider({
    slug: "groq",
    name: "Groq",
    env: { apiKey: "GROQ_API_KEY" },
    stt: makeGroqStt({
      ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}),
      ...(cfg.fetch ? { fetch: cfg.fetch } : {}),
      ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
      ...cfg.stt,
    }),
  })
}

/** The default provider instance: key from the environment. */
export const groq: VoiceProvider = createGroqProvider()
export default groq
