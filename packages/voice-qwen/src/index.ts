import { defineVoiceProvider, type VoiceProvider } from "@agentproto/voice"
import { makeQwenRealtime, type QwenRealtimeConfig } from "./realtime.js"

export {
  makeQwenRealtime,
  DEFAULT_REALTIME_MODEL,
  QWEN_LANGUAGES,
  type QwenRealtimeConfig,
  type QwenTurnDetection,
} from "./realtime.js"
export { nodeSocketFactory, qwenRealtimeUrl, DEFAULT_REGION, LEGACY_WS_BASE_URL, type QwenTransport } from "./transport.js"

export type QwenProviderConfig = QwenRealtimeConfig

/**
 * Build the provider; the key is read lazily, at each call, from
 * `QWEN_API_KEY` (alias `DASHSCOPE_API_KEY`) unless given.
 */
export function createQwenProvider(cfg: QwenProviderConfig = {}): VoiceProvider {
  return defineVoiceProvider({
    slug: "qwen",
    name: "Qwen",
    env: { apiKey: "QWEN_API_KEY", aliases: ["DASHSCOPE_API_KEY"] },
    realtime: makeQwenRealtime(cfg),
  })
}

/** The default provider instance: key from the environment. */
export const qwen: VoiceProvider = createQwenProvider()
export default qwen
