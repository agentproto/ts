/**
 * @agentproto/catalog-sync
 *
 * Build-time generator framework for @agentproto/model-catalog. Catalog data
 * (prices, model lists) is GENERATED from pinned provider sources, not
 * hand-committed. Each generator reads a committed snapshot
 * (`snapshots/<id>.json`) and emits a `*.generated.ts` drop-in for the
 * catalog package.
 */

export type {
  CatalogSource,
  CatalogGenerator,
  GeneratedFiles,
  GeneratorContext,
} from "./types.js"
export { defineGenerator } from "./types.js"
export { runGenerators } from "./runner.js"
export type { RunGeneratorsOptions, RunGeneratorsResult } from "./runner.js"
export {
  llmOpenRouterGenerator,
  OPENROUTER_ENDPOINTS_SOURCE,
} from "./generators/llm-openrouter.js"
export { llmRequestyGenerator } from "./generators/llm-requesty.js"
export {
  llmOpencodeGoGenerator,
  llmOpencodeZenGenerator,
} from "./generators/llm-opencode.js"
export { llmHuggingfaceGenerator } from "./generators/llm-huggingface.js"
export { voiceElevenlabs } from "./generators/voice-elevenlabs.js"
export { voiceMinimax } from "./generators/voice-minimax.js"
export {
  audioOpenAILive,
  AUDIO_OPENAI_LIVE_SOURCE,
  isLiveAudioId,
} from "./generators/audio-openai-live.js"
export { imageReplicate } from "./generators/image-replicate.js"
export {
  mediaOpenRouterImage,
  mediaOpenRouterVideo,
} from "./generators/media-openrouter.js"
export {
  reviewedRefresh,
  refreshSources,
} from "./refresh-workflow.js"
export type {
  RefreshableSource,
  SourceRefreshResult,
  CatalogFileDiff,
  ReviewedRefreshOptions,
  ReviewedRefreshResult,
} from "./refresh-workflow.js"
export {
  OPENAI_LLM_SOURCE,
  OPENAI_MODELS_SOURCE,
  OPENAI_PRICING_SOURCE,
  OPENAI_SOURCES,
} from "./sources/openai.js"
export { CATALOG_CHANGELOG_PATH } from "./runner.js"
export {
  computeAddedAtLedger,
  isoDateFromUnixSeconds,
  ledgerAbsPath,
  ledgerRelPath,
  readLedger,
  serializeLedger,
  todayIso,
} from "./added-at.js"
export type { AddedAtLedger } from "./added-at.js"
export {
  fetchedAtLedgerAbsPath,
  fetchedAtLedgerRelPath,
  hashJson,
  readFetchedAtLedger,
  resolveFetchedAt,
  serializeFetchedAtLedger,
} from "./fetched-at.mjs"
export type { FetchedAtEntry, FetchedAtLedger } from "./fetched-at.mjs"
export {
  appendChangelog,
  CATALOG_CHANGELOG_HEADER,
  diffModelIds,
  extractRecordIds,
  renderChangelogSection,
} from "./changelog.js"
export type { GeneratorChangelogEntry, ModelIdDiff } from "./changelog.js"
