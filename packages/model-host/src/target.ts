/**
 * A target is the pair (offer, flavor) a model can be woken on, with everything
 * placement needs to know. Provider names appear only as opaque ids.
 */
import type { ArtifactFormat, Jurisdiction, Quantization } from "./core"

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

/** The kind of lane a target is. */
export type TargetKind = "per_token" | "managed_endpoint" | "on_demand_container" | "rented_machine" | "local"

/** Per-token price, EUR per million tokens, excl. tax. */
export interface TokenPricing {
  inputEurPerMTok: number
  /** Cached-input price; absent = same as input. */
  cacheEurPerMTok?: number
  outputEurPerMTok: number
  /** Billing step in tokens (1 or absent = exact). */
  billingStepTokens?: number
  /** Minimum billed tokens per request. */
  minBilledTokens?: number
}

/** Hourly price details beyond the catalog rate. */
export interface HourlyPricing {
  /** Billing step in seconds (e.g. 60 = per started minute). */
  billingStepSeconds?: number
  /** Minimum billed duration per start, seconds. */
  minBilledSeconds?: number
}

export interface TargetLimits {
  /** Upper bound of replicas the lane can run. */
  maxReplicas?: number
  /** Quota left, declared in configuration or read from the provider; unit is provider-defined. */
  quotaRemaining?: number
  quotaSource?: "declared" | "read"
  /** Number of adapters that can be loaded at once. */
  maxLoadedAdapters?: number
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
  /** Lane kind; absent = unspecified (legacy hourly targets). */
  kind?: TargetKind
  /**
   * Catalog price, EUR / hour, excl. tax. For a per-token target (`tokenPricing`
   * set) there is no hourly price: set 0, and read it through `hourlyEur()`.
   */
  catalogEurPerHour: number
  /** Per-token price: the second price form, for `per_token` lanes. */
  tokenPricing?: TokenPricing
  hourlyPricing?: HourlyPricing
  /** Capacity: replicas, remaining quota, loadable adapters. */
  limits?: TargetLimits
  /** Artifact formats the lane accepts; absent = unspecified. */
  acceptedFormats?: readonly ArtifactFormat[]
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

/** Hourly cost used by hourly math; 0 for a per-token target (it has no hourly price). */
export function hourlyEur(t: Pick<Target, "catalogEurPerHour" | "tokenPricing">): number {
  if (t.tokenPricing) return 0
  return Number.isFinite(t.catalogEurPerHour) ? t.catalogEurPerHour : 0
}

/** Catalog cost in EUR of a token usage on a per-token target; undefined when the target has no token pricing. */
export function tokenCostEur(t: Pick<Target, "tokenPricing">, u: { input: number; cached?: number; output: number }): number | undefined {
  const p = t.tokenPricing
  if (!p) return undefined
  const step = (n: number) => (p.billingStepTokens && p.billingStepTokens > 1 ? Math.ceil(n / p.billingStepTokens) * p.billingStepTokens : n)
  const cached = u.cached ?? 0
  const billedIn = Math.max(0, step(u.input - cached))
  const cost = (billedIn * p.inputEurPerMTok + step(cached) * (p.cacheEurPerMTok ?? p.inputEurPerMTok) + step(u.output) * p.outputEurPerMTok) / 1e6
  const floor = ((p.minBilledTokens ?? 0) * Math.min(p.inputEurPerMTok, p.outputEurPerMTok)) / 1e6
  return Math.round(Math.max(cost, floor) * 1e9) / 1e9
}
