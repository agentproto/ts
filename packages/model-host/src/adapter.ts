/**
 * Portability check, run when an adapter is registered, BEFORE training is
 * paid for: on which targets can it be served hot, merged, or not at all?
 */
import type { Quantization } from "./core"
import type { AdapterSpec, ModelRegistryEntry } from "./registry"
import type { Target } from "./target"

export type AdapterServing = "hot" | "merged" | "impossible"

export interface PortabilityVerdict {
  mode: AdapterServing
  reasons: string[]
}

export interface PortabilityOptions {
  quantization: Quantization
  /** Serving stack identifier (e.g. an image tag): a hot adapter is trusted on a hybrid base only if verified on it. */
  stack: string
  /** How many adapters will be hot at once on this deployment. */
  hotAdapterCount?: number
}

export function adapterPortability(
  base: ModelRegistryEntry,
  adapter: AdapterSpec,
  target: Target,
  opts: PortabilityOptions,
): PortabilityVerdict {
  const why: string[] = []
  if (adapter.baseId !== base.id) {
    return { mode: "impossible", reasons: [`adapter trained on ${adapter.baseId}, not ${base.id}`] }
  }
  if (!target.capabilities.quantizations.includes(opts.quantization)) {
    return { mode: "impossible", reasons: [`target does not serve ${opts.quantization}`] }
  }

  // Reasons that force a merged (blue/green) artifact.
  if (base.architecture === "moe") why.push("mixture-of-experts base: adapters have to be merged")
  if (base.architecture === "hybrid_linear" && !adapter.verifiedEffectiveOn?.includes(opts.stack)) {
    why.push(
      `hybrid linear-attention base: a hot adapter loads without error but was measured to have no numeric effect; not verified on stack ${opts.stack}`,
    )
  }
  if (!target.capabilities.hotLora) why.push("target cannot load adapters at runtime")
  const maxRank = target.capabilities.maxLoraRank
  if (maxRank !== undefined && adapter.rank > maxRank) why.push(`rank ${adapter.rank} exceeds target maximum ${maxRank}`)
  if (adapter.touchesEmbeddings && !target.capabilities.embeddingAdapters) why.push("adapter touches embedding layers")
  if (opts.quantization === "fp8" && (opts.hotAdapterCount ?? 1) > 1 && !target.capabilities.multiLoraFp8) {
    why.push("several hot adapters on an fp8 base are not supported by the target")
  }

  return why.length === 0 ? { mode: "hot", reasons: [] } : { mode: "merged", reasons: why }
}

/**
 * Did loading an adapter change the model? Compares per-token logprobs of the
 * same greedy continuation with and without the adapter. Identical logprobs
 * (within `epsilon`) mean the adapter is a numeric no-op: the load "succeeded"
 * but nothing was applied. This is the qualification test for a hot adapter.
 */
export function adapterHasEffect(
  baseLogprobs: readonly number[],
  adapterLogprobs: readonly number[],
  epsilon = 1e-4,
): boolean {
  if (baseLogprobs.length === 0 || baseLogprobs.length !== adapterLogprobs.length) {
    throw new RangeError("logprob arrays must be non-empty and of equal length")
  }
  return baseLogprobs.some((v, i) => Math.abs(v - adapterLogprobs[i]!) > epsilon)
}
