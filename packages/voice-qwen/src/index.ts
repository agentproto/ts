import { defineVoiceProvider, type VoiceProvider } from "@agentproto/voice"
import { makeQwenLive, type QwenLiveConfig } from "./live.js"
import { makeQwenRealtime, type QwenRealtimeConfig } from "./realtime.js"

export {
  makeQwenRealtime,
  DEFAULT_REALTIME_MODEL,
  QWEN_LANGUAGES,
  type QwenRealtimeConfig,
  type QwenTurnDetection,
} from "./realtime.js"
export {
  makeQwenLive,
  LIVE_SERVICE_MODEL,
  DEFAULT_LIVE_FOREGROUND_MODEL,
  DEFAULT_LIVE_VOICE,
  type QwenLiveConfig,
  type QwenLiveSession,
  type QwenLiveProvider,
} from "./live.js"
export {
  nodeSocketFactory,
  qwenRealtimeUrl,
  qwenLiveUrl,
  DEFAULT_REGION,
  LEGACY_WS_BASE_URL,
  QWENCLOUD_WS_BASE_URL,
  type QwenTransport,
} from "./transport.js"

export type QwenProviderConfig = QwenRealtimeConfig

/**
 * Build the provider; the key is read lazily, at each call, from
 * `QWEN_API_KEY` (alias `DASHSCOPE_API_KEY`) unless given. Its realtime
 * engine is `qwen-realtime`; the Live engine is a provider of its own
 * (`createQwenLiveProvider`), one realtime per provider.
 */
export function createQwenProvider(cfg: QwenProviderConfig = {}): VoiceProvider {
  return defineVoiceProvider({
    slug: "qwen",
    name: "Qwen",
    env: { apiKey: "QWEN_API_KEY", aliases: ["DASHSCOPE_API_KEY"] },
    realtime: makeQwenRealtime(cfg),
  })
}

/**
 * The Live service (`qwen-audio-3.1-live`) as a provider of its own, selected
 * with `VOICE_PROVIDER=qwen-live`. The key is read lazily from
 * `QWEN_LIVE_API_KEY`, then `QWEN_API_KEY` (alias `DASHSCOPE_API_KEY`),
 * unless given.
 */
export function createQwenLiveProvider(cfg: QwenLiveConfig = {}): VoiceProvider {
  return defineVoiceProvider({
    slug: "qwen-live",
    name: "Qwen Live",
    env: { apiKey: "QWEN_LIVE_API_KEY", aliases: ["QWEN_API_KEY", "DASHSCOPE_API_KEY"] },
    realtime: makeQwenLive(cfg),
  })
}

/** The default provider instance: key from the environment. */
export const qwen: VoiceProvider = createQwenProvider()
/** The default Live provider instance: key from the environment. */
export const qwenLive: VoiceProvider = createQwenLiveProvider()
export default qwen
