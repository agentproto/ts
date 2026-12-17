// GENERATED FILE — do not edit; regenerate with scripts/catalog-sync/sync-mistral.mjs (data: Mistral GET /v1/model-catalog?surface=vibe-code + the prices of mistral-pricing.generated.ts, synced 2026-12-17T22:25:21.627Z)

export interface MistralVibeModel {
  id: string
  label: string
  /** Other ids the model answers to. */
  aliases: readonly string[]
  /** Set when the model needs a higher subscription plan than the key's. */
  requires?: string
  /** USD per 1M tokens; absent when the model has no per-token list price. */
  listPrice?: { inputPer1M: number; outputPer1M: number }
  /** Blended list price (input 3 : output 1) over that of mistral-large-4-0 (1.0). */
  relativeCost?: number
  /** low: at most 0.5, medium: at most 1.5, high: above. */
  costTier?: "low" | "medium" | "high"
}

export const MISTRAL_VIBE_MODELS: readonly MistralVibeModel[] = [
  { id: "mistral-large-4-0", label: "Mistral Large 4", aliases: ["mistral-large-4"], listPrice: { inputPer1M: 0.7, outputPer1M: 2.1 }, relativeCost: 1, costTier: "medium" },
  { id: "mistral-5-0-flash", label: "Mistral 5 Flash (Preview)", aliases: ["mistral-5-flash","mistral-flash-5-0"], listPrice: { inputPer1M: 0.21, outputPer1M: 0.6 }, relativeCost: 0.2929, costTier: "low" },
  { id: "mistral-5-0-nano", label: "Mistral 5 Nano (Preview)", aliases: ["mistral-5-nano","mistral-nano-5-0"], listPrice: { inputPer1M: 0.105, outputPer1M: 0.3 }, relativeCost: 0.1464, costTier: "low" },
  { id: "mistral-medium-latest", label: "Mistral Medium 3.5", aliases: ["mistral-medium","mistral-medium-3.5","mistral-vibe-cli-latest"], listPrice: { inputPer1M: 1.5, outputPer1M: 7.5 }, relativeCost: 2.8571, costTier: "high" },
  { id: "zai-glm-5-3", label: "GLM 5.3 (Mistral Hosted)", aliases: ["glm-5-3","zai-glm-5","zai-glm-latest"], listPrice: { inputPer1M: 1.4, outputPer1M: 4.4 }, relativeCost: 2.0476, costTier: "high" },
  { id: "zai-glm-5-3-flash", label: "GLM 5.3 Flash (Mistral Hosted)", aliases: [], listPrice: { inputPer1M: 0.15, outputPer1M: 0.5 }, relativeCost: 0.2262, costTier: "low" },
  { id: "zai-glm-5-3-flash-vibe-free", label: "GLM 5.3 Flash (Mistral Hosted)", aliases: ["zai-glm-5-3-flash"], requires: "higher_plan", listPrice: { inputPer1M: 0.15, outputPer1M: 0.5 }, relativeCost: 0.2262, costTier: "low" },
  { id: "deepseek-v4-1-flash-1017", label: "DeepSeek V4.1 Flash (Mistral Hosted)", aliases: [], listPrice: { inputPer1M: 0.3, outputPer1M: 1.2 }, relativeCost: 0.5, costTier: "low" },
  { id: "zai-glm-5-4", label: "GLM 5.4 (Mistral Hosted)", aliases: [], listPrice: { inputPer1M: 1.4, outputPer1M: 4.4 }, relativeCost: 2.0476, costTier: "high" },
]
