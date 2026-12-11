/**
 * A target is the pair (offer, flavor) a model can be woken on, with everything
 * placement needs to know. Provider names appear only as opaque ids.
 */
import type { Jurisdiction, Quantization } from "./core"

export type AutoStopKind = "scale_to_zero" | "max_duration" | "none"

export interface AutoStop {
  kind: AutoStopKind
  /** Window / maximum duration in seconds. */
  seconds?: number
}

export interface TargetCapabilities {
  /** The serving stack can load/unload an adapter at runtime. */
  hotLora: boolean
  maxLoraRank?: number
  /** Several adapters at once on an fp8 base. */
  multiLoraFp8?: boolean
  /** Adapters trained on embedding / lm_head layers. */
  embeddingAdapters?: boolean
  quantizations: readonly Quantization[]
  toolCalling: boolean
}

/** A qualification identifies the base, quantization, image and optional exact adapter. */
export interface QualificationKey {
  baseId: string
  quantization: Quantization
  image: string
  /** 64 lowercase hex characters, without a sha256: prefix; omitted for the unadapted base. */
  adapterSha256?: string
}

export interface Target {
  id: string
  provider: string
  /** Provider-side reserve (project / account); a second reserve has its own quota. */
  reserve: string
  /** Flavor name; (reserve, flavor) is the rested pair of the fallback ladder. */
  flavor: string
  gpuMemoryGb: number
  jurisdiction: Jurisdiction
  /** The provider is a company under EU law. */
  euCompany: boolean
  /** Catalog price, EUR / hour, excl. tax. */
  catalogEurPerHour: number
  /** Whether the credit factor applies (spend is covered by credit). */
  creditEligible: boolean
  autoStop: AutoStop
  capabilities: TargetCapabilities
  /** Measured wake delays, seconds; absent = unmeasured. */
  measured?: { coldStartSeconds?: number; typicalQueueSeconds?: number; worstQueueSeconds?: number }
  /** Qualified (base, quantization, image) triples. */
  qualified: readonly QualificationKey[]
  /** Quota the reserve declares full in configuration: the wake skips it. */
  declaredFull?: boolean
}

export const pairKey = (t: Pick<Target, "provider" | "reserve" | "flavor">): string =>
  `${t.provider}/${t.reserve}/${t.flavor}`

export function isQualified(t: Target, k: QualificationKey): boolean {
  if (k.adapterSha256 !== undefined && !/^[a-f0-9]{64}$/.test(k.adapterSha256)) return false
  return t.qualified.some(q => q.baseId === k.baseId && q.quantization === k.quantization && q.image === k.image && q.adapterSha256 === k.adapterSha256)
}
