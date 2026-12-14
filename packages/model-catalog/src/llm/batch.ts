import type { LlmBatchFacet } from "../schema/llm.js"

const DAY_MS = 24 * 60 * 60 * 1000

const NO_NATIVE_BATCH: LlmBatchFacet = {
  supported: false,
  cancellation: "unsupported",
  webhook: false,
}

// Provider defaults describe native API routes and omit unpublished limits.
const PROVIDER_BATCH = new Map<string, LlmBatchFacet>([
  // https://platform.claude.com/docs/en/build-with-claude/batch-processing
  ["anthropic", {
    supported: true, multiplier: 0.5, windowMs: DAY_MS,
    maxRequests: 100_000, maxBytes: 256_000_000, cancellation: "supported", webhook: false,
  }],
  // https://developers.openai.com/api/docs/guides/batch
  ["openai", {
    supported: true, multiplier: 0.5, windowMs: DAY_MS,
    maxRequests: 50_000, maxBytes: 200_000_000, cancellation: "supported", webhook: true,
  }],
  // https://ai.google.dev/gemini-api/docs/batch-api
  ["google", {
    supported: true, multiplier: 0.5, windowMs: DAY_MS,
    maxBytes: 2_000_000_000, cancellation: "supported", webhook: true,
  }],
  // https://docs.mistral.ai/inference/batch-processing
  ["mistral", {
    supported: true, multiplier: 0.5, windowMs: DAY_MS,
    maxRequests: 1_000_000, maxInlineRequests: 9_999, cancellation: "supported", webhook: false,
  }],
  // https://docs.grok.com/developers/pricing
  ["xai", {
    supported: true, multiplier: 0.8, windowMs: DAY_MS,
    cancellation: "supported", webhook: false,
  }],
  ["deepseek", NO_NATIVE_BATCH],
])

/** Capabilities of a provider's native service. A specific model may have narrower support. */
export function getProviderBatchFacet(provider: string): LlmBatchFacet | undefined {
  return PROVIDER_BATCH.get(provider)
}

const DISCOUNTED_XAI_MODELS = new Set([
  "grok-4.3", "grok-4.5", "grok-4.6", "grok-4.7", "grok-4.20-multi-agent-0309",
  "grok-4.20-0309-reasoning", "grok-4.20-0309-non-reasoning",
])

/** An xAI model outside the published discount list has no known batch rate here. */
export function isDiscountedXaiBatchModel(modelId: string): boolean {
  return DISCOUNTED_XAI_MODELS.has(modelId.replace(/-latest$/, ""))
}
