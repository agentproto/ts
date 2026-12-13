/**
 * @agentproto/quota: unified, provider-neutral quota status.
 *
 * One QuotaStatus shape with a mandatory `basis`, a never-throw QuotaReader
 * contract, and a reader registry. Unknown is omitted, never fabricated.
 *
 * @see https://agentproto.sh/docs/aip-67
 */

export const SPEC_NAME = "quota/v1" as const
export const SPEC_VERSION = "1.0.0-alpha" as const

export {
  QUOTA_BASES,
  QUOTA_READ_FAILURE_CODES,
  quotaCreditsSchema,
  quotaStatusSchema,
  quotaWindowSchema,
} from "./types.js"
export type {
  QuotaBasis,
  QuotaCredits,
  QuotaProfile,
  QuotaReadContext,
  QuotaReadFailure,
  QuotaReadFailureCode,
  QuotaReader,
  QuotaStatus,
  QuotaWindow,
} from "./types.js"
export {
  buildQuotaStatus,
  remainingPctFromCounts,
  remainingPctFromUsed,
} from "./build.js"
export type { BuildQuotaStatusInput } from "./build.js"
export { QuotaReaderRegistry, defineQuotaReader } from "./registry.js"
export {
  parseAnthropicUnifiedRateLimitHeaders,
  quotaFromAnthropicHeaders,
} from "./readers/anthropic.js"
export type {
  AnthropicHeadersInput,
  AnthropicUnifiedWindow,
  AnthropicUnifiedWindows,
} from "./readers/anthropic.js"
export {
  createAnthropicOAuthQuotaReader,
  quotaFromAnthropicUnifiedUtilization,
} from "./readers/anthropic-oauth.js"
export type { AnthropicOAuthQuotaReaderOptions } from "./readers/anthropic-oauth.js"
export { quotaFromCodexRateLimits } from "./readers/codex.js"
export type {
  CodexCredits,
  CodexRateLimits,
  CodexRateLimitsInput,
  CodexRateLimitWindow,
} from "./readers/codex.js"
export { createCodexQuotaReader, quotaFromCodexUsagePayload } from "./readers/codex-usage.js"
export type { CodexQuotaReaderOptions, CodexUsageLogin } from "./readers/codex-usage.js"
export { createMistralQuotaReader } from "./readers/mistral.js"
export type { MistralQuotaReaderOptions } from "./readers/mistral.js"
export { createMoonshotQuotaReader } from "./readers/moonshot.js"
export { createOpenRouterQuotaReader } from "./readers/openrouter.js"
export {
  ANTIGRAVITY_USAGE_SOURCE,
  AntigravityUsageError,
  createAntigravityQuotaReader,
  quotaFromAntigravityUsageJson,
} from "./readers/antigravity-usage.js"
export type { AntigravityQuotaReaderOptions } from "./readers/antigravity-usage.js"
