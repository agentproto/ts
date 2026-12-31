import { defineVoiceProvider, type VoiceProvider } from "@agentproto/voice"
import type { ModelCard } from "./card.js"
import { makePttsEngine, type PttsEngineOptions } from "./engines/ptts.js"
import type { LocalTtsEngine } from "./engine.js"
import { makeLocalTts, type LocalTts } from "./local.js"
import { PHONON_40M_FR } from "./model-cards.js"

export interface LocalProviderConfig {
  /** Model card. Default: `PHONON_40M_FR`. */
  card?: ModelCard
  /** Engine adapter. Default: the `ptts` adapter configured by `ptts`. */
  engine?: LocalTtsEngine
  /** Options for the default `ptts` adapter when `engine` is omitted. */
  ptts?: PttsEngineOptions
  /** Default voice label or id for calls that omit `voiceId`. */
  voiceId?: string
  /** Default language for calls that omit `language`. */
  language?: string
}

export interface LocalProvider extends VoiceProvider {
  readonly tts: LocalTts
  readonly modelCard: ModelCard
  readonly engine: LocalTtsEngine
}

/**
 * Build the local speech provider. The default pairs the `ptts` engine with
 * the Phonon 40m French model card; pass another engine and card without
 * changing any shared code. No API key is read or required; local synthesis
 * costs nothing.
 */
export function createLocalProvider(cfg: LocalProviderConfig = {}): LocalProvider {
  const card = cfg.card ?? PHONON_40M_FR
  const engine = cfg.engine ?? makePttsEngine(cfg.ptts)
  const tts = makeLocalTts({
    engine,
    card,
    ...(cfg.voiceId !== undefined ? { voiceId: cfg.voiceId } : {}),
    ...(cfg.language !== undefined ? { language: cfg.language } : {}),
  })
  const provider = defineVoiceProvider({
    slug: "local",
    name: "Local",
    env: { apiKey: "LOCAL_API_KEY" },
    tts,
  })
  return {
    ...provider,
    tts,
    modelCard: card,
    engine,
  }
}

/** The default provider instance: `ptts` with the Phonon 40m French card. */
export const local: LocalProvider = createLocalProvider()
export default local
