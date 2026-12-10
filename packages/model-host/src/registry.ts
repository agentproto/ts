/**
 * Model registry entries: what a base model is, how it may be adapted, and what
 * we know from evaluation. Shaped to be a faithful machine-readable version of
 * a human catalogue (family, architecture, usages, availability, status) with
 * evaluation metadata so that future bases can be entered before they are served.
 */
import { stricterDataClass, type DataClass, type ModelRef, type Quantization } from "./core"

/**
 * `dense`: plain transformer. `hybrid_linear`: mixes linear-attention layers
 * (measured: a hot-loaded adapter was accepted and had NO numeric effect).
 * `moe`: mixture of experts (adapters usually have to be merged).
 */
export type Architecture = "dense" | "hybrid_linear" | "moe"

export type EvalStatus = "candidate" | "to_test" | "tested" | "qualified" | "rejected"

export interface EvaluationMeta {
  status: EvalStatus
  /** Who/what flagged or measured it (free text, e.g. "reported 2026-12-10"). */
  source?: string
  /** Free-form measured numbers (e.g. {"agentic_output_tokens_delta_pct": -26}). Unverified claims must say so in `notes`. */
  metrics?: Readonly<Record<string, number>>
  notes?: string
  /** Task families the model is aimed at. */
  usages?: readonly string[]
}

export interface ModelRegistryEntry {
  /** Stable id, e.g. "qwen3.5-27b". */
  id: string
  family: string
  architecture: Architecture
  totalParamsB: number
  /** Active parameters per token (MoE). Equals totalParamsB for dense. */
  activeParamsB: number
  /** Weight variants we hold or may hold, each designated by { address, fingerprint, quantization }. */
  variants: readonly ModelRef[]
  evaluation: EvaluationMeta
  /** Data class of the weights' provenance (open weights are `open`). */
  dataClass: DataClass
}

export interface AdapterSpec {
  id: string
  baseId: string
  rank: number
  /** Trained with embedding / lm_head layers. */
  touchesEmbeddings: boolean
  /** Target module names (e.g. "q_proj"). */
  targetModules: readonly string[]
  /** Class of the data it was trained on; propagates to merged models. */
  dataClass: DataClass
  /** Set once a logprob comparison proved it changes outputs on a given serving stack. */
  verifiedEffectiveOn?: readonly string[]
}

export class RegistryError extends Error {}

export function validateEntry(e: ModelRegistryEntry): void {
  if (!e.id) throw new RegistryError("entry id is required")
  if (e.totalParamsB <= 0 || e.activeParamsB <= 0) throw new RegistryError(`${e.id}: parameter counts must be > 0`)
  if (e.activeParamsB > e.totalParamsB) throw new RegistryError(`${e.id}: active params cannot exceed total`)
  if (e.architecture === "dense" && e.activeParamsB !== e.totalParamsB) {
    throw new RegistryError(`${e.id}: dense models have active == total`)
  }
  if (e.evaluation.status === "qualified" && e.variants.length === 0) {
    throw new RegistryError(`${e.id}: a qualified model needs at least one weight variant`)
  }
}

export class ModelRegistry {
  private readonly entries = new Map<string, ModelRegistryEntry>()

  add(e: ModelRegistryEntry): this {
    validateEntry(e)
    if (this.entries.has(e.id)) throw new RegistryError(`duplicate model id: ${e.id}`)
    this.entries.set(e.id, e)
    return this
  }

  get(id: string): ModelRegistryEntry | undefined {
    return this.entries.get(id)
  }

  list(filter?: { status?: EvalStatus; architecture?: Architecture }): ModelRegistryEntry[] {
    return [...this.entries.values()].filter(
      e =>
        (!filter?.status || e.evaluation.status === filter.status) &&
        (!filter?.architecture || e.architecture === filter.architecture),
    )
  }

  variant(id: string, q: Quantization): ModelRef | undefined {
    return this.entries.get(id)?.variants.find(v => v.quantization === q)
  }

  /** A model we can only plan for: no served variant yet. */
  unserved(): ModelRegistryEntry[] {
    return this.list().filter(e => e.variants.length === 0)
  }
}

/** The data class of a merged artifact = stricter of base and adapter. */
export function mergedDataClass(base: ModelRegistryEntry, adapter: AdapterSpec): DataClass {
  return stricterDataClass(base.dataClass, adapter.dataClass)
}
