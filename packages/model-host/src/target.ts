/**
 * A target is the pair (offer, flavor) a model can be woken on, with everything
 * placement needs to know. Provider names appear only as opaque ids.
 */
import type { DeploymentPhase } from "./lease"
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
  /**
   * Phases the provider bills. Absent = only `ready`. A provider that also bills
   * the time spent initializing or starting lists those phases here; read it
   * through `billedSeconds` / `hourlyCostByPhaseEur`.
   */
  billedPhases?: readonly DeploymentPhase[]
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
  /**
   * Longest this rung may wait in the host queue (seconds) when another rung follows
   * in the ladder; the effective bound is min(hostWaitSeconds, queueTimeoutSeconds).
   * The last rung keeps the full queueTimeoutSeconds.
   */
  hostWaitSeconds?: number
  /**
   * Longest the initializing + starting phases may last (seconds). On expiry the
   * machine is stopped and the ladder advances.
   */
  startTimeoutSeconds?: number
  /**
   * Refuse a requested image that carries no `@sha256:` digest. Set it on targets
   * whose provider is not the one the qualification was made on: a tag or a
   * registry name proves nothing there, only the content digest does.
   */
  requireDigest?: boolean
}

export const pairKey = (t: Pick<Target, "provider" | "reserve" | "flavor">): string =>
  `${t.provider}/${t.reserve}/${t.flavor}`

/** The content digest of an image reference (`registry/name@sha256:<hex>`), if it has one. */
export function imageDigest(image: string): string | undefined {
  return /@sha256:([a-z0-9]+)$/i.exec(image)?.[1]?.toLowerCase()
}

/**
 * Image match: when both references carry a digest, only the digests are
 * compared (registry and tag are ignored); otherwise the strings must be equal.
 */
export function sameImage(qualified: string, requested: string): boolean {
  const a = imageDigest(qualified)
  const b = imageDigest(requested)
  if (a !== undefined && b !== undefined) return a === b
  return qualified === requested
}

export function isQualified(t: Target, k: QualificationKey): boolean {
  if (k.adapterSha256 !== undefined && !/^[a-f0-9]{64}$/.test(k.adapterSha256)) return false
  if (t.requireDigest && imageDigest(k.image) === undefined) return false
  return t.qualified.some(q => q.baseId === k.baseId && q.quantization === k.quantization && sameImage(q.image, k.image) && q.adapterSha256 === k.adapterSha256)
}

/**
 * Hourly cost used by hourly math; 0 for a per-token target (it has no hourly price).
 * Hourly caps and ranking therefore do not constrain a per-token lane's real spend:
 * token lanes need their own budget (see `tokenCostEur`).
 */
export function hourlyEur(t: Pick<Target, "catalogEurPerHour" | "tokenPricing">): number {
  if (t.tokenPricing) return 0
  return Number.isFinite(t.catalogEurPerHour) ? t.catalogEurPerHour : 0
}

/**
 * Catalog cost in EUR of a token usage on a per-token target; undefined when the
 * target has no token pricing. Each meter (fresh input, cached input, output) is
 * rounded up to `billingStepTokens` on its own, as providers bill meters separately.
 * When the billed total is under `minBilledTokens`, the shortfall is billed at the
 * rate of the meter with the most tokens (output on a tie), so the minimum follows
 * what the request actually consumed.
 */
export function tokenCostEur(t: Pick<Target, "tokenPricing">, u: { input: number; cached?: number; output: number }): number | undefined {
  const p = t.tokenPricing
  if (!p) return undefined
  const step = (n: number) => (p.billingStepTokens && p.billingStepTokens > 1 ? Math.ceil(n / p.billingStepTokens) * p.billingStepTokens : n)
  const cached = Math.max(0, u.cached ?? 0)
  const meters = [
    { tokens: step(Math.max(0, u.input - cached)), rate: p.inputEurPerMTok },
    { tokens: step(cached), rate: p.cacheEurPerMTok ?? p.inputEurPerMTok },
    { tokens: step(Math.max(0, u.output)), rate: p.outputEurPerMTok },
  ]
  let cost = meters.reduce((a, m) => a + m.tokens * m.rate, 0) / 1e6
  const total = meters.reduce((a, m) => a + m.tokens, 0)
  const min = p.minBilledTokens ?? 0
  if (total < min) {
    const dominant = meters.reduce((best, m) => (m.tokens >= best.tokens ? m : best))
    cost += ((min - total) * dominant.rate) / 1e6
  }
  return Math.round(cost * 1e9) / 1e9
}

/** Catalog cost in EUR of `seconds` on an hourly target, applying the billing step and per-start minimum. */
export function hourlyCostEur(t: Pick<Target, "catalogEurPerHour" | "tokenPricing" | "hourlyPricing">, seconds: number): number {
  if (seconds < 0) throw new RangeError("seconds must be >= 0")
  const h = t.hourlyPricing
  let billed = Math.max(seconds, h?.minBilledSeconds ?? 0)
  if (h?.billingStepSeconds && h.billingStepSeconds > 1) billed = Math.ceil(billed / h.billingStepSeconds) * h.billingStepSeconds
  return Math.round(((hourlyEur(t) * billed) / 3600) * 1e6) / 1e6
}

/** Seconds spent in each phase, as observed by the caller. */
export type PhaseDurations = Partial<Record<DeploymentPhase, number>>

/**
 * Pure: the seconds that are billed, i.e. the time spent in the phases the
 * pricing lists in `billedPhases` (absent = `ready` only). Negative or
 * non-finite durations count as 0.
 */
export function billedSeconds(phaseDurations: PhaseDurations, pricing?: Pick<HourlyPricing, "billedPhases">): number {
  const phases = pricing?.billedPhases ?? ["ready"]
  let total = 0
  for (const p of new Set(phases)) {
    const d = phaseDurations[p]
    if (d !== undefined && Number.isFinite(d) && d > 0) total += d
  }
  return total
}

/** Catalog cost in EUR of a stay described by its per-phase durations: only the billed phases count, then the step and minimum apply. */
export function hourlyCostByPhaseEur(t: Pick<Target, "catalogEurPerHour" | "tokenPricing" | "hourlyPricing">, phaseDurations: PhaseDurations): number {
  return hourlyCostEur(t, billedSeconds(phaseDurations, t.hourlyPricing))
}
