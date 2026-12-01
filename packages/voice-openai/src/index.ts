import { defineVoiceProvider, type VoiceProvider } from "@agentproto/voice"
import { makeOpenAIRealtime, type OpenAIRealtimeConfig } from "./realtime.js"
import { makeOpenAILive, type OpenAILiveConfig } from "./live.js"
import { makeOpenAIStt, type OpenAISttConfig } from "./stt.js"
import { makeOpenAITts, type OpenAITtsConfig } from "./tts.js"
import type { OpenAITransport } from "./transport.js"

export { makeOpenAIStt, wavFromPcm16, type OpenAISttConfig } from "./stt.js"
export { makeOpenAITts, type OpenAITtsConfig } from "./tts.js"
export { makeOpenAIRealtime, type OpenAIRealtimeConfig, type OpenAITurnDetection, type OpenAIInputTranscription } from "./realtime.js"
export { makeOpenAILive, type OpenAILiveConfig } from "./live.js"
export { nodeSocketFactory, type OpenAITransport } from "./transport.js"

export interface OpenAIProviderConfig extends OpenAITransport {
  apiKey?: string | (() => string | undefined)
  stt?: Omit<OpenAISttConfig, keyof OpenAITransport | "apiKey">
  tts?: Omit<OpenAITtsConfig, keyof OpenAITransport | "apiKey">
  realtime?: Omit<OpenAIRealtimeConfig, keyof OpenAITransport | "apiKey">
  live?: Omit<OpenAILiveConfig, keyof OpenAITransport | "apiKey">
}

/** Build the provider; the key is read lazily, at each call, from `OPENAI_API_KEY` unless given. */
export function createOpenAIProvider(cfg: OpenAIProviderConfig = {}): VoiceProvider {
  const t: OpenAITransport = {
    ...(cfg.socket ? { socket: cfg.socket } : {}),
    ...(cfg.fetch ? { fetch: cfg.fetch } : {}),
    ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
    ...(cfg.wsBaseUrl ? { wsBaseUrl: cfg.wsBaseUrl } : {}),
  }
  const apiKey = cfg.apiKey
  return defineVoiceProvider({
    slug: "openai",
    name: "OpenAI",
    env: { apiKey: "OPENAI_API_KEY" },
    // `whisper` is the historical value of VOICE_STT_PROVIDER.
    valueAliases: { stt: ["whisper"] },
    stt: makeOpenAIStt({ ...t, ...(apiKey !== undefined ? { apiKey } : {}), ...cfg.stt }),
    tts: makeOpenAITts({ ...t, ...(apiKey !== undefined ? { apiKey } : {}), ...cfg.tts }),
    realtime: makeOpenAIRealtime({ ...t, ...(apiKey !== undefined ? { apiKey } : {}), ...cfg.realtime }),
  })
}

/**
 * The Live API (`gpt-live-1.1`) as a provider of its own, selected with
 * `VOICE_PROVIDER=openai-live`. The key is read from `OPENAI_API_KEY`
 * (`OPENAI_LIVE_API_KEY` is the canonical name the registry looks up first).
 */
export function createOpenAILiveProvider(cfg: OpenAIProviderConfig = {}): VoiceProvider {
  const t: OpenAITransport = {
    ...(cfg.socket ? { socket: cfg.socket } : {}),
    ...(cfg.fetch ? { fetch: cfg.fetch } : {}),
    ...(cfg.baseUrl ? { baseUrl: cfg.baseUrl } : {}),
    ...(cfg.wsBaseUrl ? { wsBaseUrl: cfg.wsBaseUrl } : {}),
  }
  return defineVoiceProvider({
    slug: "openai-live",
    name: "OpenAI Live",
    env: { apiKey: "OPENAI_LIVE_API_KEY", aliases: ["OPENAI_API_KEY"] },
    realtime: makeOpenAILive({ ...t, ...(cfg.apiKey !== undefined ? { apiKey: cfg.apiKey } : {}), ...cfg.live }),
  })
}

/** The default provider instance: key from the environment. */
export const openai: VoiceProvider = createOpenAIProvider()
export const openaiLive: VoiceProvider = createOpenAILiveProvider()
export default openai
