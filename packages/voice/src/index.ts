export * from "./types.js"
export { defineVoiceProvider, apiKeyName } from "./define.js"
export {
  makeVoiceRegistry,
  VOICE_CATALOG,
  type VoiceRegistry,
  type VoiceRegistryOptions,
  type VoiceProviderInfo,
} from "./registry.js"
export {
  resolveVoiceSelection,
  type VoiceSelection,
  type VoiceEnvSource,
} from "./selection.js"

export {
  readVoicePreferences,
  writeVoicePreferences,
  voicePreferencesPath,
  type VoicePreferences,
  type VoiceUse,
  type VoiceUsePreference,
} from "./preferences.js"
export { startRealtime } from "./realtime.js"
export {
  createLogicalTurnEnd,
  type LogicalTurnEndOptions,
  type LogicalTurnEndHandle,
} from "./logical-turn-end.js"
export {
  createSemanticTurnEnd,
  describeUtterance,
  SEMANTIC_TURN_END_DEFAULTS,
  type SemanticTurnEnd,
  type SemanticTurnEndInput,
  type SemanticTurnEndOptions,
  type SemanticTurnEndSettings,
  type SemanticTurnEndVerdict,
  type UtteranceDescription,
} from "./semantic-turn-end.js"
export {
  TURN_END_LANGUAGES,
  turnEndBaseLanguage,
  normalizeTurnEndText,
  type TurnEndLanguageData,
} from "./turn-end-lang.js"
export {
  resolveSemanticTurnEnd,
  type ResolvedSemanticTurnEnd,
  type SemanticTurnEndHoldSettings,
  type SemanticTurnEndSpec,
} from "./semantic-turn-end-config.js"
export {
  createReplyHold,
  type ReplyHold,
  type ReplyHoldDecision,
  type ReplyHoldEstimator,
  type ReplyHoldOptions,
  type ReplyHoldStats,
  type ReplyHoldVerdictRecord,
} from "./reply-hold.js"
export { MAX_CUE_WORDS, cueWords, createCueLimiter, type CueLimiter, type CueLimiterOptions } from "./cue-limiter.js"
export {
  MAX_BACKCHANNEL_WORDS,
  BACKCHANNEL_DATA,
  isImportantText,
  normalizeListeningCues,
  decideListeningCue,
  applyGain,
  trimSilence,
  createListeningController,
  createNativeMurmurFilter,
  type BackchannelLanguageData,
  type ListeningCueSettings,
  type ListeningCueInput,
  type ListeningCueDecision,
  type ListeningController,
  type ListeningControllerOptions,
  type ListeningCueEvent,
  type NativeMurmurFilter,
  type NativeMurmurFilterOptions,
} from "./backchannel.js"
export { VoiceConfigError } from "./config-error.js"
export {
  startCascade,
  ttsModeFromEnv,
  ttsTransportFromEnv,
  type CascadeOptions,
  type CascadeVadOptions,
  type CascadeBargeInOptions,
  type CascadeBrainInput,
} from "./cascade/start-cascade.js"
export { consumeBrain, BrainStalledError, type BrainGuardOptions } from "./cascade/brain-guard.js"
export { wrapSttStream, openSttSession, type SttSession } from "./cascade/stt-session.js"
export {
  createSttDedup,
  DEFAULT_STT_DEDUP,
  type SttDedup,
  type SttDedupOptions,
} from "./cascade/stt-dedup.js"
export { Pcm16ChunkAligner, isEvenPcm16, wavFromPcm16 } from "./pcm16.js"
export { makeUsageMeter, type UsageMeter } from "./usage.js"
export {
  createProcessorRuntime,
  defineObserver,
  defineTransformer,
  validateProcessors,
  ProcessorConfigError,
  type BrainEvent,
  type CallContext,
  type HookItems,
  type Observer,
  type ProcessorConfigErrorCode,
  type ProcessorEvent,
  type ProcessorOutput,
  type ProcessorRuntime,
  type ProcessorRuntimeOptions,
  type ProcessorStats,
  type TextChunk,
  type TranscriptItem,
  type Transformer,
  type TransformResult,
  type VoiceHook,
  type VoiceProcessor,
  type VoiceProcessors,
} from "./processors.js"
export { VOICE_DEFAULTS, VOICE_ENV } from "./defaults.js"
export { guardVoiceCall, DEFAULT_POLL_INTERVAL_MS } from "./billing-gate.js"
export type { VoiceBillingGate, VoiceBalanceDirective, VoiceAuthDecision, VoiceFarewell, VoiceEndReason, VoiceCallProgress, GuardedVoiceCall, GuardOptions, GuardResult } from "./billing-gate.js"
export { createPlaybackClock, type PlaybackClock, type PlaybackView } from "./playback-clock.js"
export type { CallPlayback, PlaybackWaitResult } from "./cascade/pipeline.js"
export { deltasToIterable } from "./brain-iterable.js"
export {
  usageToCatalogEvents,
  catalogModelId,
  normalizeModelId,
  type CatalogProviderMapping,
  type CatalogUsageOptions,
  type CatalogUsageEvent,
} from "./catalog-usage.js"
