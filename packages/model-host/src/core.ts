/**
 * The four kernel types. They are shared with the future jobs interface and
 * are frozen early: they are the cross-cutting types that break a contract.
 *
 *   1. ErrorCode      (see errors.ts)
 *   2. ResourceRef    : a reference to something a provider created
 *   3. CostEvent      : a cost record (estimated or billed)
 *   4. DataClass      : the class of the data a model or adapter was built from
 */

// ── 2. ResourceRef ─────────────────────────────────────────────────────────

export type ResourceKind = "deployment" | "job" | "volume" | "model" | "adapter"

export interface ResourceRef {
  /** Opaque provider id. Only drivers interpret it. */
  provider: string
  kind: ResourceKind
  id: string
  /** Provider-side reserve (project / account) the resource lives in. */
  reserve?: string
  /** Labels written on creation; an orphan inventory relies on them. */
  labels?: Readonly<Record<string, string>>
}

export function resourceKey(ref: ResourceRef): string {
  return `${ref.provider}:${ref.reserve ?? "-"}:${ref.kind}:${ref.id}`
}

// ── 3. CostEvent ───────────────────────────────────────────────────────────

export interface CostEvent {
  /** ISO-8601 instant the cost was observed. */
  at: string
  resource: ResourceRef
  /** "estimate" is computed from catalog price x duration; "billed" is read from the provider. */
  basis: "estimate" | "billed"
  /** Catalog cost in EUR: the unit of every budget, alert and ceiling. */
  catalogCostEur: number
  /** Placement score cost (catalog x credit factor). Never used for budgets. */
  scoreCostEur?: number
  seconds: number
  reason: "wake" | "hold" | "serve" | "queue" | "job" | "other"
  requestId?: string
}

/** Catalog cost of `seconds` of a resource priced `pricePerHourEur` (EUR, excl. tax). */
export function catalogCost(pricePerHourEur: number, seconds: number): number {
  if (pricePerHourEur < 0 || seconds < 0) throw new RangeError("price and seconds must be >= 0")
  return round6((pricePerHourEur * seconds) / 3600)
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6
}

// ── 4. DataClass ───────────────────────────────────────────────────────────

/**
 * `open`: freely shareable. `internal`: ours, not for third parties unless a rule
 * says so. `restricted`: rights-holder data; the class propagates to everything
 * derived from it (adapters, merged models).
 */
export type DataClass = "open" | "internal" | "restricted"

const DATA_CLASS_RANK: Record<DataClass, number> = { open: 0, internal: 1, restricted: 2 }

/** The stricter of two classes (propagation to derived artifacts). */
export function stricterDataClass(a: DataClass, b: DataClass): DataClass {
  return DATA_CLASS_RANK[a] >= DATA_CLASS_RANK[b] ? a : b
}

/** Where data may physically live. */
export type DataLocation = "france" | "eu" | "any"

/**
 * A target's jurisdiction. `france` ⊂ `eu` ⊂ `other`; `device` is the user's own
 * machine: data never leaves it, so it satisfies every location requirement.
 */
export type Jurisdiction = "france" | "eu" | "other" | "device"

export function locationAllows(required: DataLocation, actual: Jurisdiction): boolean {
  if (required === "any" || actual === "device") return true
  if (required === "eu") return actual === "france" || actual === "eu"
  return actual === "france"
}

// ── Model designation ──────────────────────────────────────────────────────

export type Quantization = "bf16" | "fp16" | "fp8" | "int8" | "int4" | "gguf"

/** On-disk weight format, distinct from the quantization (a gguf file also has a quantization level). */
export type ModelFormat = "safetensors" | "gguf" | "mlx"

/** What a target accepts to serve: a runtime adapter, a merged model, or a gguf / mlx artifact. */
export type ArtifactFormat = "adapter" | "merged" | "gguf" | "mlx"

/** A model is designated by { address, fingerprint, quantization } and nothing more (format is optional). */
export interface ModelRef {
  /** Where the weights are (provider-neutral address string). */
  address: string
  /** Content fingerprint (hash of the weight files or of their index). */
  fingerprint: string
  quantization: Quantization
  /** Weight file format; absent = unspecified (treated as safetensors by callers that care). */
  format?: ModelFormat
}
